/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: exit_worktree ツールの定義。enter_worktree（packages/core/src/tools/enter-worktree.ts）で
// 作った git worktree から抜ける。action='keep' は worktree をディスクに残して案内だけ返し、
// action='remove' は安全確認（所有セッション・未コミット変更・未マージのコミット）を通ったときだけ
// worktree ディレクトリとブランチを削除する。実際の git 操作は packages/core/src/services/gitWorktreeService.ts、
// セッションのサイドカー（--resume 用の worktree 情報）は packages/core/src/services/worktreeSessionService.ts が担う。
// 削除はデータ損失につながるため、権限判定（'ask'）と確認ダイアログ（type: 'exec'）で AUTO_EDIT でも必ず確認させる。

import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
  ToolExecuteConfirmationDetails,
  ToolResult,
  ToolConfirmationOutcome,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  GitWorktreeService,
  readWorktreeSessionMarkerOutcome,
  worktreeBranchForSlug,
} from '../services/gitWorktreeService.js';
import {
  readWorktreeSession,
  clearWorktreeSession,
  isSessionRuntimeActive,
  type WorktreeSession,
} from '../services/worktreeSessionService.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isNodeError } from '../utils/errors.js';
import {
  extractWorktreeFromPath,
  parseWorktreeRoot,
} from '../utils/worktree-root.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { raceWithAbort } from '../utils/race-with-abort.js';

const debugLogger = createDebugLogger('EXIT_WORKTREE');

// 【補足】モデルが渡す引数。action は 'keep' | 'remove' の文字列リテラルのユニオン型（Java の enum 的な使い方）。
export interface ExitWorktreeParams {
  /**
   * The name (slug) of the worktree to exit, as provided to or returned
   * by `enter_worktree`.
   * （抜ける worktree の名前（slug）。`enter_worktree` に渡した、または返された値）
   */
  name: string;
  /**
   * What to do with the worktree:
   * - `'keep'` — leave the worktree directory and branch intact for later use.
   * - `'remove'` — delete the worktree directory and branch.
   *
   * 日本語
   * worktree をどうするか:
   * - `'keep'` — 後で使えるよう worktree ディレクトリとブランチをそのまま残す。
   * - `'remove'` — worktree ディレクトリとブランチを削除する。
   */
  action: 'keep' | 'remove';
  /**
   * When `action='remove'`, must be `true` to delete a worktree that has
   * uncommitted changes (tracked or untracked).
   * （`action='remove'` のとき、未コミットの変更（追跡中・未追跡いずれも）がある worktree を削除するには `true` が必要）
   */
  discard_changes?: boolean;
}

// 【補足】LLM 向けのツール説明文。文字列は変更しないこと。
const exitWorktreeDescription = `Exits a worktree previously created by ${ToolNames.ENTER_WORKTREE}.

## Behavior

- \`action='keep'\` — preserves the worktree directory and branch on disk so it can be revisited later. Use when work is in progress and the user might come back to it.
- \`action='remove'\` — deletes the worktree directory and branch. **Refuses to run** if the worktree contains uncommitted changes (tracked or untracked) unless \`discard_changes: true\` is set. Use when the work is committed (or intentionally being discarded).

## When to Use

Only invoke this tool when the user explicitly asks to leave or clean up a worktree (e.g. "exit the worktree", "remove that worktree", "we're done with the worktree"). Always pass the same \`name\` that was used with \`${ToolNames.ENTER_WORKTREE}\`.
`;

// 【補足】成功時に llmContent として JSON 文字列化して返す内容。
interface ExitWorktreeOutput {
  action: 'keep' | 'remove';
  worktreePath: string;
  worktreeBranch: string;
  message: string;
}

class ExitWorktreeInvocation extends BaseToolInvocation<
  ExitWorktreeParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ExitWorktreeParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return this.params.action === 'remove'
      ? `Remove worktree "${this.params.name}"`
      : `Keep worktree "${this.params.name}"`;
  }

  /**
   * `action: 'remove'` deletes a worktree directory and (when safe) its
   * branch. Other destructive tools (`edit`, `write_file`,
   * `run_shell_command`) prompt by default; this tool should too. The
   * `keep` action is non-destructive (it only restores the original
   * working directory) and falls back to the framework default.
   *
   * 日本語
   * `action: 'remove'` は worktree ディレクトリと（安全な場合は）そのブランチを削除する。他の破壊的なツール
   * （`edit`、`write_file`、`run_shell_command`）は既定で確認を求めるので、このツールもそうすべき。
   * `keep` アクションは非破壊的（元の作業ディレクトリに戻すだけ）なので、フレームワークの既定に従う。
   * 【注意: 実装との差異】execute() の keep 処理は cwd を変更せず、パスを案内する結果を返すだけで、
   * 「元の作業ディレクトリに戻す」処理は行っていない（enter_worktree 側も cwd を切り替えない）。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return this.params.action === 'remove' ? 'ask' : 'allow';
  }

  /**
   * Override the framework's default `type: 'info'` confirmation for
   * `action: 'remove'` so it is NOT silently auto-approved in
   * `AUTO_EDIT` mode.
   *
   * Background: `permissionFlow.ts:isAutoEditApproved` auto-approves
   * any tool whose `confirmationDetails.type` is `'edit'` or `'info'`
   * when the session is in `AUTO_EDIT`. The base `BaseToolInvocation`
   * returns `type: 'info'` by default, which means a `getDefaultPermission`
   * of `'ask'` still gets bypassed in AUTO_EDIT — the data-loss path
   * we explicitly closed for `DEFAULT` mode. Returning `type: 'exec'`
   * (the same bucket `run_shell_command` lives in) keeps the
   * confirmation prompt for AUTO_EDIT users too. `keep` falls through
   * to the base info-type since it is non-destructive.
   *
   * 日本語
   * `action: 'remove'` の場合、フレームワーク既定の `type: 'info'` の確認を上書きし、
   * `AUTO_EDIT` モードで黙って自動承認されないようにする。
   *
   * 背景: `permissionFlow.ts:isAutoEditApproved` は、セッションが `AUTO_EDIT` のとき、
   * `confirmationDetails.type` が `'edit'` または `'info'` のツールを自動承認する。基底の `BaseToolInvocation` は
   * 既定で `type: 'info'` を返すので、`getDefaultPermission` が `'ask'` でも AUTO_EDIT では素通りしてしまい、
   * `DEFAULT` モードで明示的に塞いだデータ損失の経路が開いてしまう。`type: 'exec'`
   * （`run_shell_command` と同じ分類）を返すことで、AUTO_EDIT のユーザーにも確認プロンプトを出し続ける。
   * `keep` は非破壊的なので、基底の info 型にそのまま任せる。
   */
  override async getConfirmationDetails(
    signal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    if (this.params.action !== 'remove') {
      return super.getConfirmationDetails(signal);
    }
    const target = await raceWithAbort(signal, () =>
      this.resolveConfirmationTarget(),
    );
    const worktreePath = target.worktreePath;
    const branch = target.branch;
    // 【補足】確認ダイアログに表示する「実行されるコマンド相当」の文字列。実際には GitWorktreeService が削除を行う（表示用）。
    const command =
      `git worktree remove ${worktreePath}` + ` && git branch -d ${branch}`;
    const details: ToolExecuteConfirmationDetails = {
      type: 'exec',
      title: `Remove worktree "${this.params.name}"`,
      command,
      rootCommand: 'git',
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence handled by coreToolScheduler via PM rules. （何もしない: 「常に許可」等の永続化は coreToolScheduler が権限マネージャー（PM）のルールで処理する）
      },
    };
    return details;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    // Mirror `enter_worktree`: anchor at the repo top-level so we look
    // for the worktree under the same directory it was created in.
    // Otherwise launching `qwen` from a subdirectory of a monorepo would
    // make exit_worktree look at `<subdir>/.qwen/worktrees/<slug>`,
    // which never exists, and every call would return "Worktree not
    // found" even when the worktree is alive.
    //
    // 日本語
    // `enter_worktree` と同様に: リポジトリのトップレベルを基点にし、作成時と同じディレクトリの下で
    // worktree を探す。そうしないと、モノレポのサブディレクトリから `qwen` を起動したとき、exit_worktree は
    // 決して存在しない `<subdir>/.qwen/worktrees/<slug>` を見ることになり、worktree が生きていても
    // 毎回「Worktree not found」を返してしまう。
    const cwd = this.config.getTargetDir();
    let worktreeRoot: string;
    try {
      worktreeRoot = parseWorktreeRoot(
        this.config.getWorktreeRoot?.(),
      ).normalized;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      debugLogger.warn(`exit_worktree: invalid worktree.root: ${reason}`);
      return errorResult(`Invalid worktree.root setting: ${reason}`);
    }
    const probe = new GitWorktreeService(cwd, { worktreeRoot });
    const projectRoot =
      (await raceWithAbort(signal, () => probe.getRepoTopLevel())) ?? cwd;
    let service =
      projectRoot === cwd
        ? probe
        : new GitWorktreeService(projectRoot, { worktreeRoot });

    // 【補足】まずは slug から期待されるパスとブランチ名を求める。見つからない場合は以下の順で再解決する:
    //  (a) 現在のセッションのサイドカーに記録された worktree（resolveCurrentSessionWorktree）
    //  (b) cwd 自体が管理対象の worktree 内である場合（resolveManagedWorktreeFromCwd）
    let worktreePath = service.getUserWorktreePath(this.params.name);
    let branch = worktreeBranchForSlug(this.params.name);
    let currentWorktreeSession: WorktreeSession | null = null;
    let currentSessionInWorktree = false;
    let ownerProjectRoot = projectRoot;

    // Confirm the worktree directory actually exists before doing anything.
    // Distinguish ENOENT ("not found", legitimate) from any other I/O
    // failure (permission, EIO, ENOTDIR) — the previous bare `catch`
    // collapsed all of them into "Worktree not found" with no log,
    // making it impossible to diagnose a real filesystem problem.
    //
    // 日本語
    // 何かをする前に、worktree ディレクトリが実在することを確認する。ENOENT（「見つからない」、正当なケース）と
    // それ以外の I/O 失敗（権限、EIO、ENOTDIR）を区別する — 以前の素の `catch` はそれらをすべてログなしで
    // 「Worktree not found」にまとめてしまい、本当のファイルシステムの問題を診断できなかった。
    let exists = false;
    try {
      exists = await raceWithAbort(signal, () => isDirectory(worktreePath));
    } catch (error) {
      signal.throwIfAborted();
      debugLogger.warn(`exit_worktree: cannot stat ${worktreePath}: ${error}`);
      return errorResult(
        `Cannot access worktree at ${worktreePath} (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    if (!exists) {
      const resolved = await raceWithAbort(signal, () =>
        this.resolveCurrentSessionWorktree(worktreeRoot),
      );
      if (resolved) {
        service = resolved.service;
        worktreePath = resolved.worktreePath;
        branch = resolved.branch;
        currentWorktreeSession = resolved.session;
        exists = true;
      } else {
        const current = await raceWithAbort(signal, () =>
          resolveManagedWorktreeFromCwd(cwd, this.params.name, worktreeRoot),
        );
        if (current) {
          service = new GitWorktreeService(current.repoRoot, { worktreeRoot });
          worktreePath = current.worktreePath;
          branch = worktreeBranchForSlug(this.params.name);
          currentSessionInWorktree = true;
          ownerProjectRoot = current.repoRoot;
          exists = true;
        }
      }
    }
    if (!exists) {
      return errorResult(
        `Worktree "${this.params.name}" not found at ${worktreePath}.`,
      );
    }

    if (this.params.action === 'keep') {
      // Phase C update: preserve the sidecar on `keep`. `keep` means
      // "the worktree directory and branch remain on disk so it can be
      // revisited later" — clearing the persisted binding would force
      // a subsequent `--resume` (or interactive Footer / WorktreeExitDialog)
      // to forget the worktree the user just chose to retain. The model
      // can still reference the absolute path from the tool result;
      // dropping the sidecar served no purpose beyond invalidating the
      // restore mechanism. (PR #4174 review #3259975245.)
      //
      // 日本語
      // Phase C の更新: `keep` ではサイドカーを保持する。`keep` は「worktree ディレクトリとブランチを
      // ディスクに残し、後で戻れるようにする」という意味であり、永続化した紐付けを消すと、その後の `--resume`
      // （や対話モードのフッター / WorktreeExitDialog）が、ユーザーが残すと決めた worktree を忘れてしまう。
      // モデルはツール結果の絶対パスを引き続き参照できるので、サイドカーを消しても復元の仕組みを
      // 無効にする以外の意味がなかった。（PR #4174 review #3259975245）
      const output: ExitWorktreeOutput = {
        action: 'keep',
        worktreePath,
        worktreeBranch: branch,
        message:
          `Kept worktree "${this.params.name}" at ${worktreePath}. ` +
          `Resume work there by referencing this path in subsequent tool calls.`,
      };
      return {
        llmContent: JSON.stringify(output),
        returnDisplay: `Kept worktree **${this.params.name}** at \`${worktreePath}\``,
      };
    }

    // action === 'remove' — three independent guards:
    //
    // 0. Session ownership: refuse to drop a worktree that was created
    //    by a different session. Without this, a prompt injection (or
    //    just a confused model) in session A could enumerate
    //    `.qwen/worktrees/` and call `exit_worktree` with a name
    //    belonging to session B, destroying its work. Worktrees
    //    created before this guard existed lack the marker; we treat
    //    those as "owner unknown" and allow removal (matches prior
    //    behaviour) but log so operators can see when the guard is
    //    bypassed.
    //
    // 日本語
    // action === 'remove' — 3 つの独立したガード:
    //
    // 0. セッションの所有権: 別のセッションが作った worktree の削除を拒否する。これが無いと、
    //    セッション A でのプロンプトインジェクション（または単に混乱したモデル）が `.qwen/worktrees/` を
    //    列挙し、セッション B の名前で `exit_worktree` を呼んで、その作業を破壊できてしまう。
    //    このガード導入前に作られた worktree にはマーカーが無いので「所有者不明」として扱い、
    //    削除を許可する（従来の挙動と同じ）が、ガードが迂回されたことを運用者が分かるようログを残す。
    const markerOutcome = await raceWithAbort(signal, () =>
      readWorktreeSessionMarkerOutcome(worktreePath),
    );
    const currentSessionId = this.config.getSessionId();
    if (markerOutcome.state === 'inconclusive') {
      // The marker changed identity (or vanished) mid-read — a concurrent
      // ownership transfer is in flight. Refuse rather than read that as
      // "no marker": removal is destructive and the owner is unknown.
      // 読み取り中にマーカーが別物に変わった（または消えた）— 所有権の移譲が並行して進行中。
      // これを「マーカーなし」と解釈せず拒否する: 削除は破壊的で、所有者が不明だから。
      return errorResult(
        `Refusing to remove worktree "${this.params.name}" — its session ` +
          `ownership marker could not be read conclusively (it changed ` +
          `while being read). Retry, or remove it manually with ` +
          `\`git worktree remove ${worktreePath}\`.`,
      );
    }
    // 【補足】owner: マーカーに記録された所有セッション ID（マーカーなしなら null）。
    // 所有者が別セッションでも、(1) そのセッションのランタイムが動いておらず、かつ (2) 現在のセッションが
    // そのパスを所有している（サイドカー一致）か cwd がその worktree 内である、なら「古いマーカー」として削除を許す。
    const owner =
      markerOutcome.state === 'owned' ? markerOutcome.sessionId : null;
    if (owner !== null && owner !== currentSessionId) {
      currentWorktreeSession ??= await raceWithAbort(signal, () =>
        this.readCurrentWorktreeSession(),
      );
      // A sidecar carrying `supersededBy` is proof the marker is *not* stale:
      // the worktree-reset transfer deliberately retains the superseded
      // sidecar with the same slug and path, so without this term the hatch
      // below collapses to `ownerActive` and a resumed superseded session
      // drops the checkout (and branch) the replacement now owns.
      //
      // 日本語
      // `supersededBy` を持つサイドカーは、マーカーが古く「ない」ことの証拠になる: worktree のリセット時の
      // 移譲処理は、置き換えられたサイドカーを同じ slug・パスのまま意図的に残すため、この条件が無いと
      // 下の抜け道（hatch）が `ownerActive` だけの判定に縮退し、再開された置き換え前のセッションが、
      // 置き換え後のセッションが所有するチェックアウト（とブランチ）を削除してしまう。
      const currentSessionOwnsPath =
        currentWorktreeSession?.slug === this.params.name &&
        currentWorktreeSession.supersededBy === undefined &&
        samePath(currentWorktreeSession.worktreePath, worktreePath);
      const ownerRoots = currentWorktreeSession
        ? [
            currentWorktreeSession.originalCwd,
            currentWorktreeSession.worktreePath,
          ]
        : [ownerProjectRoot, worktreePath];
      // 【補足】所有セッションが生きているかの確認に失敗した場合は true（生きている）とみなす＝安全側に倒す。
      const ownerActive = await raceWithAbort(signal, () =>
        isSessionRuntimeActive(owner, ownerRoots).catch((error) => {
          debugLogger.warn(
            `exit_worktree: failed to check owner runtime ${owner}: ${error}`,
          );
          return true;
        }),
      );
      if (
        ownerActive ||
        (!currentSessionOwnsPath && !currentSessionInWorktree)
      ) {
        return errorResult(
          `Refusing to remove worktree "${this.params.name}" — it was ` +
            `created by a different session (owner=${owner}). Resume the ` +
            `owning session to drop it, or remove it manually with ` +
            `\`git worktree remove ${worktreePath}\`.`,
        );
      }
      debugLogger.warn(
        `exit_worktree: allowing session ${currentSessionId} to remove ` +
          `${worktreePath}; stale marker owner=${owner}`,
      );
    }
    if (owner === null) {
      debugLogger.warn(
        `exit_worktree: worktree ${worktreePath} has no session marker; ` +
          `allowing removal from session ${currentSessionId}`,
      );
    }

    // 1. Uncommitted edits (working tree dirty). Bypassed by
    //    `discard_changes: true`.
    // 2. Commits on the worktree branch that no other local branch or
    //    remote ref points at. Deleting the branch would lose them, so
    //    we refuse unconditionally — the user must merge, push, or
    //    rename the branch elsewhere first. There is no "discard
    //    commits" flag because losing committed work is rarely what the
    //    user means by "remove worktree".
    //
    // 日本語
    // 1. 未コミットの編集（作業ツリーが dirty）。`discard_changes: true` で迂回できる。
    // 2. worktree のブランチ上にあり、他のローカルブランチやリモート参照のどれからも指されていないコミット。
    //    ブランチを削除するとそれらが失われるので、無条件に拒否する — ユーザーは先にマージ、プッシュ、
    //    または別名でブランチを残す必要がある。「コミットを破棄する」フラグは無い。コミット済みの作業を
    //    失うことは、ユーザーが「worktree を削除」と言うときに意図していることはまず無いため。
    if (!this.params.discard_changes) {
      const counts = await raceWithAbort(signal, () =>
        service.countWorktreeChanges(worktreePath),
      );
      if (counts === null) {
        // Inspecting the worktree itself failed — most likely a corrupt
        // git index, a permission problem, or the worktree dir was
        // mutated under us. Refuse rather than suggesting
        // `discard_changes: true`, which would tell the user to bypass
        // a safety check whose precondition is unknown. The user should
        // diagnose the underlying repo problem first.
        //
        // 日本語
        // worktree 自体の検査に失敗した — 恐らく git インデックスの破損、権限の問題、または worktree
        // ディレクトリが処理中に変更された。前提条件が不明な安全チェックを迂回させることになるので、
        // `discard_changes: true` を勧めずに拒否する。ユーザーはまず根本のリポジトリの問題を診断すべき。
        return errorResult(
          `Cannot inspect worktree "${this.params.name}" — git status failed against ${worktreePath}. ` +
            `Check filesystem permissions and repository integrity, then call ${ToolNames.EXIT_WORKTREE} again.`,
        );
      }
      const total = counts.tracked + counts.untracked;
      if (total > 0) {
        return errorResult(
          `Refusing to remove worktree "${this.params.name}" — it has ` +
            `${counts.tracked} tracked change(s) and ${counts.untracked} untracked file(s). ` +
            `Commit or stash first, or call again with \`discard_changes: true\`.`,
        );
      }
    }

    // A named creation (enter_worktree) provably owns its slug ref; a
    // detached session worktree or one branched in place does not. The
    // sidecar's recorded branch tells the two apart, and its base lets
    // the unmerged check distinguish agent commits from an unreachable
    // creation base. Read the sidecar even when the directory exists at
    // the expected path (the common case), and only trust it when it
    // names THIS worktree — the session may track a different one.
    //
    // 日本語
    // 名前付きで作成されたもの（enter_worktree）は slug のブランチ参照を所有していると証明できるが、
    // detached のセッション worktree や、その場でブランチを切ったものはそうではない。サイドカーに記録された
    // ブランチで両者を区別でき、その基点コミット（base）によって、未マージ判定がエージェントのコミットと
    // 到達不能な作成時の基点とを区別できる。ディレクトリが期待どおりのパスに存在する場合（よくあるケース）でも
    // サイドカーを読み、それがこの worktree を指しているときだけ信頼する — セッションは別の worktree を
    // 追跡しているかもしれないため。
    const slugBranch = worktreeBranchForSlug(this.params.name);
    const sessionSidecar = await raceWithAbort(signal, () =>
      this.readCurrentWorktreeSession(),
    );
    const sidecarForThis =
      sessionSidecar?.slug === this.params.name ? sessionSidecar : null;
    const branchOwned =
      sidecarForThis?.worktreeBranch === slugBranch &&
      sidecarForThis?.worktreeBranch !== '';
    const creationBase =
      sidecarForThis?.worktreeBase ?? sidecarForThis?.originalHeadCommit;

    // 【補足】初期値 true: 判定が失敗した場合も「未マージあり」として安全側に倒し、削除を拒否する。
    let hasUnmerged = true;
    try {
      hasUnmerged = await raceWithAbort(signal, () =>
        service.hasUnmergedWorktreeCommits(this.params.name, creationBase),
      );
    } catch (error) {
      signal.throwIfAborted();
      // Service-level helper logs its own failures, but the caller
      // context is what an operator would grep for ("why did
      // exit_worktree refuse?"). Add a second log here so the chain
      // (caller → reason it asked → underlying git error) is intact.
      //
      // 日本語
      // サービス側のヘルパーも自身の失敗をログに出すが、運用者が grep するのは呼び出し側の文脈
      // （「なぜ exit_worktree は拒否したのか」）である。ここでも 2 つ目のログを出し、
      // （呼び出し元 → 問い合わせた理由 → 根本の git エラー）という連鎖が途切れないようにする。
      debugLogger.warn(
        `exit_worktree: hasUnmergedWorktreeCommits failed for ${branch}: ${error}`,
      );
    }
    if (hasUnmerged) {
      return errorResult(
        `Refusing to remove worktree "${this.params.name}" — its branch ` +
          `\`${branch}\` has commits that no other branch or remote ref ` +
          `points at, and deleting the branch would lose them. Merge, ` +
          `push, or rename the branch first, then call ${ToolNames.EXIT_WORKTREE} again.`,
      );
    }

    // 【補足】ここまでのガードを通過したら削除する。branchOwned が false ならブランチは削除しない（keptBranch として残る）。
    const result = await service.removeUserWorktree(this.params.name, {
      deleteBranch: true,
      branchOwned,
      baseCommit: creationBase,
      signal,
    });
    if (!result.success) {
      return errorResult(result.error ?? 'Failed to remove worktree.');
    }

    // Report what actually happened, never a deletion inferred from the
    // slug name: a detached or in-place-branched worktree may delete no
    // branch at all, and the branch that survives is the only handle to
    // the work once the directory is gone.
    //
    // 日本語
    // slug 名から推測した削除結果ではなく、実際に起きたことを報告する: detached や、その場でブランチを
    // 切った worktree ではブランチを 1 つも削除しない場合があり、ディレクトリが消えた後は、残ったブランチが
    // その作業にたどり着く唯一の手がかりになる。
    await this.maybeClearWorktreeSession();
    const reportedBranch = result.deletedBranch ?? result.keptBranch ?? branch;
    let message: string;
    let returnDisplay: string;
    if (result.branchPreserved) {
      // Status check passed and unmerged check passed, but the safe
      // delete still refused — most likely a race where new commits
      // landed between the checks. Be loud rather than force-deleting.
      // 状態チェックも未マージチェックも通ったのに、安全な削除（git branch -d）が最後に拒否された —
      // チェックの間に新しいコミットが入った競合（race）の可能性が高い。強制削除せず、はっきり知らせる。
      message =
        `Removed worktree directory "${this.params.name}" but kept branch ${reportedBranch} ` +
        `(git refused a safe delete at the last moment — possibly a race with another ` +
        `process). Recover with \`git branch -D ${reportedBranch}\` if you really want to discard it.`;
      returnDisplay = `Removed worktree directory **${this.params.name}**, branch \`${reportedBranch}\` preserved`;
    } else if (result.deletedBranch) {
      message = `Removed worktree "${this.params.name}" and deleted branch ${result.deletedBranch}.`;
      if (result.keptBranch) {
        message += ` Kept branch ${result.keptBranch} (the checkout's own branch).`;
      }
      returnDisplay = `Removed worktree **${this.params.name}** (branch \`${result.deletedBranch}\`)`;
    } else if (result.keptBranch) {
      message =
        `Removed worktree "${this.params.name}" but kept branch ${result.keptBranch} ` +
        `(it was not this worktree's slug branch to delete). Remove it with ` +
        `\`git branch -d ${result.keptBranch}\` if you want it gone.`;
      returnDisplay = `Removed worktree **${this.params.name}**, branch \`${result.keptBranch}\` kept`;
    } else {
      message = `Removed worktree "${this.params.name}". No branch was deleted.`;
      returnDisplay = `Removed worktree **${this.params.name}**`;
    }
    debugLogger.debug(
      `Removed user worktree: ${worktreePath} (branch=${reportedBranch})`,
    );
    const output: ExitWorktreeOutput = {
      action: 'remove',
      worktreePath,
      worktreeBranch: reportedBranch,
      message,
    };
    return {
      llmContent: JSON.stringify(output),
      returnDisplay,
    };
  }

  /**
   * Clears the WorktreeSession sidecar file iff its `slug` matches the
   * worktree being exited. We skip the clear when the sidecar names a
   * different slug because the user might have multiple worktrees on
   * disk while the sidecar tracks only one — wiping it on every exit
   * would orphan the currently-tracked worktree from the CLI's view.
   *
   * Best-effort: failures are logged, never raised.
   *
   * 日本語
   * WorktreeSession のサイドカーファイルを、その `slug` が抜けようとしている worktree と一致する場合に限り消す。
   * サイドカーが別の slug を指している場合は消さない。ユーザーはディスク上に複数の worktree を持ち得るが、
   * サイドカーが追跡するのは 1 つだけなので、抜けるたびに消すと、現在追跡中の worktree が CLI から見えなくなる。
   *
   * ベストエフォート: 失敗はログに出すだけで、例外は投げない。
   */
  private async maybeClearWorktreeSession(): Promise<void> {
    try {
      const sessionPath = this.config
        .getSessionService()
        .getWorktreeSessionPath(this.config.getSessionId());
      const existing = await readWorktreeSession(sessionPath);
      if (existing && existing.slug === this.params.name) {
        await clearWorktreeSession(sessionPath);
      }
    } catch (error) {
      debugLogger.warn(
        `exit_worktree: failed to clear WorktreeSession sidecar: ${error}`,
      );
    }
  }

  // 【補足】現在のセッションのサイドカー（worktree 情報）を読む。失敗時は null（ログのみ）。
  private async readCurrentWorktreeSession(): Promise<WorktreeSession | null> {
    try {
      const sessionPath = this.config
        .getSessionService()
        .getWorktreeSessionPath(this.config.getSessionId());
      return await readWorktreeSession(sessionPath);
    } catch (error) {
      debugLogger.warn(
        `exit_worktree: failed to read current WorktreeSession sidecar: ${error}`,
      );
      return null;
    }
  }

  // 【補足】サイドカーに記録された worktree が、指定 slug と一致し、元のリポジトリから期待されるパスと同じで、
  // 実際にディレクトリとして存在する場合だけ、その情報を返す（それ以外は null）。
  // 戻り値型 `{...} | null` はインラインのオブジェクト型と null のユニオン。
  private async resolveCurrentSessionWorktree(worktreeRoot?: string): Promise<{
    service: GitWorktreeService;
    worktreePath: string;
    branch: string;
    session: WorktreeSession;
  } | null> {
    const session = await this.readCurrentWorktreeSession();
    if (!session || session.slug !== this.params.name) {
      return null;
    }
    const service = new GitWorktreeService(session.originalCwd, {
      worktreeRoot,
    });
    const expectedPath = service.getUserWorktreePath(this.params.name);
    if (!samePath(session.worktreePath, expectedPath)) {
      return null;
    }
    try {
      if (!(await isDirectory(session.worktreePath))) {
        return null;
      }
    } catch (error) {
      debugLogger.warn(
        `exit_worktree: cannot stat sidecar worktree ${session.worktreePath}: ${error}`,
      );
      return null;
    }
    return {
      service,
      worktreePath: session.worktreePath,
      branch: session.worktreeBranch,
      session,
    };
  }

  // 【補足】確認ダイアログに表示するための worktree パスとブランチを求める（execute() と同じ順序の解決を簡略化したもの）。
  // 何も見つからなくても例外にはせず、slug から期待されるパスを返す（表示用なので）。
  private async resolveConfirmationTarget(): Promise<{
    worktreePath: string;
    branch: string;
  }> {
    const cwd = this.config.getTargetDir();
    let worktreeRoot: string | undefined;
    try {
      worktreeRoot = parseWorktreeRoot(
        this.config.getWorktreeRoot?.(),
      ).normalized;
    } catch {
      worktreeRoot = undefined;
    }
    const probe = new GitWorktreeService(cwd, { worktreeRoot });
    const projectRoot = (await probe.getRepoTopLevel()) ?? cwd;
    const service =
      projectRoot === cwd
        ? probe
        : new GitWorktreeService(projectRoot, { worktreeRoot });
    const worktreePath = service.getUserWorktreePath(this.params.name);
    try {
      if (await isDirectory(worktreePath)) {
        return {
          worktreePath,
          branch: worktreeBranchForSlug(this.params.name),
        };
      }
    } catch {
      return {
        worktreePath,
        branch: worktreeBranchForSlug(this.params.name),
      };
    }

    const resolved = await this.resolveCurrentSessionWorktree(worktreeRoot);
    if (resolved) {
      return {
        worktreePath: resolved.worktreePath,
        branch: resolved.branch,
      };
    }

    const current = await resolveManagedWorktreeFromCwd(
      cwd,
      this.params.name,
      worktreeRoot,
    );
    if (current) {
      return {
        worktreePath: current.worktreePath,
        branch: worktreeBranchForSlug(this.params.name),
      };
    }

    return {
      worktreePath,
      branch: worktreeBranchForSlug(this.params.name),
    };
  }
}

// 【補足】エラー用の ToolResult を作るヘルパー。
function errorResult(message: string): ToolResult {
  return {
    llmContent: `Error: ${message}`,
    returnDisplay: `Error: ${message}`,
    error: { message },
  };
}

// 【補足】ディレクトリなら true、存在しない（ENOENT）なら false、それ以外のエラー（権限など）は呼び出し元へ投げる。
async function isDirectory(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isDirectory();
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

// 【補足】両パスを絶対パスに正規化して比較する（シンボリックリンクは解決しない字面上の比較）。
function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

// 【補足】cwd が管理対象の worktree（<repoRoot>/<worktree.root>/<slug> 配下）の中にあり、slug が一致する場合に、
// そのリポジトリルートと worktree パスを返す。セッションが worktree 内で起動された場合の解決に使う。
async function resolveManagedWorktreeFromCwd(
  cwd: string,
  slug: string,
  worktreeRoot?: string,
): Promise<{ repoRoot: string; worktreePath: string } | null> {
  const extracted = extractWorktreeFromPath(cwd, worktreeRoot);
  if (!extracted || extracted.slug !== slug) {
    return null;
  }
  if (!(await isDirectory(extracted.worktreePath))) {
    return null;
  }
  // Verify the candidate is actually a linked git worktree of `extracted.repoRoot`
  // so a standalone repository located at `~/worktrees/repo` with
  // `worktree.root: "worktrees"` is never mistaken for a managed worktree of `~/`.
  // 候補が本当に `extracted.repoRoot` の linked git worktree であることを確認し、
  // `worktree.root: "worktrees"` の設定で `~/worktrees/repo` にある独立したリポジトリが、`~/` の管理対象の
  // worktree と誤認されないようにする。
  // 【補足】linked worktree では `.git` がディレクトリではなくファイル（本体の .git を指す gitdir: 行）になる性質を使って判定する
  // （worktree.root が既定以外に設定されている場合だけ行う）。
  const parsed = parseWorktreeRoot(worktreeRoot);
  if (!parsed.isDefault) {
    try {
      const wtGit = await fs.lstat(path.join(extracted.worktreePath, '.git'));
      const repoGit = await fs.lstat(path.join(extracted.repoRoot, '.git'));
      if (!wtGit.isFile() || (!repoGit.isDirectory() && !repoGit.isFile())) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return {
    repoRoot: extracted.repoRoot,
    worktreePath: extracted.worktreePath,
  };
}

// 【補足】exit_worktree ツールの宣言クラス。shouldDefer=true なので ToolSearch 経由で見つけてから呼ばれる。
export class ExitWorktreeTool extends BaseDeclarativeTool<
  ExitWorktreeParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.EXIT_WORKTREE;

  constructor(private readonly config: Config) {
    super(
      ExitWorktreeTool.Name,
      ToolDisplayNames.EXIT_WORKTREE,
      exitWorktreeDescription,
      Kind.Other,
      {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Slug of the worktree to exit (must match the name used in enter_worktree).',
          },
          action: {
            type: 'string',
            enum: ['keep', 'remove'],
            description:
              '"keep" preserves the worktree on disk; "remove" deletes it and its branch.',
          },
          discard_changes: {
            type: 'boolean',
            description:
              'When action="remove", must be true to delete a worktree with uncommitted changes.',
          },
        },
        required: ['name', 'action'],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — only invoked when the user explicitly asks to leave a worktree （遅延ロードする — ユーザーが明示的に worktree から抜けたいと求めたときだけ呼ばれる）
      false, // alwaysLoad （常時ロード指定なし）
      // 【補足】最後の引数は searchHint（ToolSearch 用の検索語）。
      'worktree exit leave remove keep cleanup',
    );
  }

  override validateToolParams(params: ExitWorktreeParams): string | null {
    if (typeof params.name !== 'string' || params.name.trim() === '') {
      return 'Parameter "name" must be a non-empty string.';
    }
    // `exit_worktree` never CREATES slugs: an existing `pr-<N>` worktree
    // is necessarily one of the PR-backed ones `--worktree=#<N>` creates,
    // so the reservation must not lock users out of leaving or removing it.
    // `exit_worktree` は slug を「作成」することはない: 既存の `pr-<N>` の worktree は必ず `--worktree=#<N>` が
    // 作る PR 由来のものなので、その名前の予約によってユーザーが抜けたり削除したりできなくなってはならない。
    const slugError = GitWorktreeService.validateUserWorktreeSlug(params.name, {
      allowPrBackedShape: true,
    });
    if (slugError) return slugError;

    if (params.action !== 'keep' && params.action !== 'remove') {
      return 'Parameter "action" must be either "keep" or "remove".';
    }
    if (
      params.discard_changes !== undefined &&
      typeof params.discard_changes !== 'boolean'
    ) {
      return 'Parameter "discard_changes" must be a boolean.';
    }
    return null;
  }

  protected createInvocation(params: ExitWorktreeParams) {
    return new ExitWorktreeInvocation(this.config, params);
  }
}
