/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Check tables for forks that are narrower than any rule set can express.
 *
 * Background forks need policies that are not "which tools" but "which
 * calls": autoDream may read anywhere, run shell commands only when they are
 * read-only, and write only inside one directory. Independent memory forks
 * confine both reads and writes to scoped roots. These forks replace entries
 * in the check table to enforce their call-level boundaries.
 *
 * Scoped read/write checkers only narrow the standard check. AutoDream's
 * checker replacements return their final verdict directly so a normal
 * workspace prompt cannot block the background fork.
 *
 * 日本語
 * どんなルール集合でも表せないほど狭い制限を持つフォーク（fork）用のチェック表。
 *
 * バックグラウンドのフォークに必要なのは「どのツールか」ではなく「どの呼び出しか」というポリシー。
 * 例えば autoDream はどこでも読めるが、シェルコマンドは読み取り専用のものだけ実行でき、書き込みは
 * 1 つのディレクトリ内だけ。独立メモリフォーク（independent memory fork）は読み書きの両方を
 * 決められたルートに閉じ込める。これらのフォークは、チェック表のエントリを差し替えて
 * 呼び出し単位の境界を強制する。
 *
 * 範囲限定の読み書きチェッカーは標準チェックを狭めるだけ。一方 AutoDream 用の差し替えチェッカーは
 * 最終判定を直接返すので、通常のワークスペース外プロンプトがバックグラウンドのフォークを
 * 止めてしまうことはない。
 */

import {
  isPowerShellReadOnly,
  checkPowerShellPermission,
} from '../shell-permissions/powerShellPermissions.js';
import { withReadProbe } from './rule-precedence.js';
import path from 'node:path';
import { checkReadOnlyShellCommand } from '../shell-permissions/shellReadOnlyValidation.js';
import type { HostToolChecker } from './rule-precedence.js';
import type {
  PermissionUpdate,
  ToolPermissionExtra,
  ToolPermissionReason,
} from './checker-reasons.js';
import type {
  ToolCheckContext,
  ToolCheckResult,
} from '../../permissions/manager/decision/index.js';
import {
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../tool-names.js';
import { createReadToolChecker } from './checkers/read-checker.js';
import { createWriteToolChecker } from './checkers/write-checker.js';
import { withCheckLog } from './check-logger.js';
import { withHookAsk, withToolLevelRules } from './rule-precedence.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: メインセッションとは別に裏で動くサブエージェント（フォーク）用の
// 「制限付きチェック表」を作る。buildForkCheckerMap() の呼び出し元は
// services/autoDream/autoDreamService.ts（記憶の整理を行う autoDream）と
// services/auto-memory-generation/independent-model-incremental-agent.ts（独立メモリフォーク）。
// バックグラウンドではユーザーに確認できないため、「確認が出たら止まる」ではなく
// 「許可するものだけ表に載せ、範囲外は deny」という構造で安全性を保つ。

// 【補足】入力のパス値を cwd 基準の絶対パスにする。文字列でない・空なら undefined（＝範囲外扱い）。
function absoluteToolPath(filePath: unknown, cwd: string): string | undefined {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return undefined;
  }
  return path.resolve(cwd, filePath);
}

// 【補足】filePath が dir の「中」にあるか。dir からの相対パスが空（dir 自身）・`..` で始まる（外側）・
// 絶対パス（Windows で別ドライブ等）のいずれでもなければ内側と判定する。
function isPathInsideDirectory(filePath: string, dir: string): boolean {
  const relative = path.relative(dir, path.normalize(filePath));
  return (
    relative.length > 0 &&
    !relative.startsWith('..') &&
    !path.isAbsolute(relative)
  );
}

type HostCheckResult = ToolCheckResult<
  ToolPermissionReason,
  ToolPermissionExtra,
  PermissionUpdate
>;

// 【補足】フォーク制限による deny 結果を作る。safetyCheck 帰属にし、decisionPoint を safetyCheckKind にも流用する。
function refuse(message: string, decisionPoint: string): HostCheckResult {
  return {
    kind: 'deny',
    extra: {
      decisionPoint,
      denialReason: {
        message,
        attribution: {
          type: 'safetyCheck',
          reason: message,
          safetyCheckKind: decisionPoint,
        },
        denialKind: 'permission-rule',
        decisionPoint,
      },
    },
  };
}

/**
 * Allow a shell call only when the command reads and does not write.
 *
 * The judgement is the same `checkReadOnlyShellCommand` the rest of the host
 * uses, so a command classified as read-only here is the same set of commands
 * classified as read-only everywhere else.
 *
 * 日本語
 * コマンドが読み取りだけで書き込みをしない場合に限り、シェル呼び出しを許可する。
 *
 * 判定にはホストの他の箇所と同じ `checkReadOnlyShellCommand` を使うので、ここで読み取り専用と
 * 分類されるコマンドの集合は、他のすべての場所での分類と一致する。
 *
 * 【補足】手順: 1. command が文字列でなければ deny 2. bash なら checkReadOnlyShellCommand、
 * PowerShell なら isPowerShellReadOnly で読み取り専用か判定し、違えば deny
 * 3. PowerShell は追加で通常の PowerShell 権限チェック（パス等）を通す、bash はそのまま allow。
 */
export function readOnlyShellChecker(
  shell: 'bash' | 'powershell' = 'bash',
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  return {
    async check(input: Record<string, unknown>, ctx) {
      const command = input['command'];
      if (typeof command !== 'string') {
        return refuse(
          'This context only permits read-only shell commands, and this call names no command.',
          'fork.shell.no_command.deny',
        );
      }

      const decision =
        shell === 'powershell'
          ? {
              readonly: await isPowerShellReadOnly(command, { cwd: ctx.cwd }),
              reason: 'PowerShell command is not read-only',
            }
          : checkReadOnlyShellCommand(command);
      if (!decision.readonly) {
        return refuse(
          `Only read-only shell commands are permitted in this context: ${decision.reason}`,
          'fork.shell.not_read_only.deny',
        );
      }

      if (shell === 'powershell') {
        return checkPowerShellPermission(
          { command, executionCwd: ctx.cwd, permissionCwd: ctx.cwd },
          {
            ...ctx,
            internalPaths:
              ctx.internalPaths ?? internalPaths.resolve({ cwd: ctx.cwd }),
          },
          POWERSHELL_TOOL_NAME,
        );
      }

      return {
        kind: 'allow',
        extra: {
          decisionPoint: 'fork.shell.read_only.allow',
        },
      };
    },
  };
}

/**
 * Let a fork read anywhere without running the standard path checker.
 *
 * The outer rule and mode layers still run before this checker. The checker
 * itself deliberately bypasses the normal workspace-path prompt.
 *
 * 日本語
 * 標準のパスチェッカーを通さずに、フォークがどこでも読めるようにする。
 *
 * 外側のルール層・モード層はこのチェッカーより前に動く（deny ルール等は効く）。
 * チェッカー自身はあえて、通常のワークスペース外パスのプロンプトを迂回する。
 */
export function unrestrictedReadChecker(): HostToolChecker {
  return {
    async check() {
      return {
        kind: 'allow',
        extra: {
          decisionPoint: 'fork.read.unrestricted.allow',
        },
      };
    },
  };
}

/**
 * Auto-approve a write inside one directory and deny every other target.
 *
 * Unlike directoryScopedWriteChecker, this is a final Dream verdict: the
 * memory directory can live outside the workspace and must not trigger an ask.
 *
 * 日本語
 * 1 つのディレクトリ内への書き込みは自動承認し、それ以外の書き込み先はすべて拒否する。
 *
 * directoryScopedWriteChecker と違い、これは Dream（autoDream）の最終判定: メモリディレクトリは
 * ワークスペースの外にあり得るが、それで ask を発生させてはならない。
 */
export function directoryAutoApproveWriteChecker(
  directory: string,
): HostToolChecker {
  return {
    async check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ) {
      const filePath = absoluteToolPath(input['file_path'], ctx.cwd);
      if (!filePath || !isPathInsideDirectory(filePath, directory)) {
        return refuse(
          `Writing is only allowed within ${directory} in this context.`,
          'fork.write.outside_directory.deny',
        );
      }

      return {
        kind: 'allow',
        extra: { decisionPoint: 'fork.write.memory_directory.allow' },
      };
    },
  };
}

/**
 * Allow a write only when its target sits inside one directory.
 *
 * Expressed as a check rather than an `Edit(//dir/**)` allow rule because an
 * allow rule only vouches — it would not stop a write elsewhere, it would just
 * fail to grant it, and the fork's refusing ask handler would then be the only
 * thing standing in the way. A denial is the honest shape for "this fork may
 * not write there".
 *
 * 日本語
 * 書き込み先が 1 つのディレクトリ内にある場合だけ書き込みを許可する。
 *
 * `Edit(//dir/**)` という allow ルールではなくチェックとして表現するのは、allow ルールは
 * 保証するだけだから: 他の場所への書き込みを止めるのではなく単に許可しないだけで、そうなると
 * 邪魔をするのはフォークの「拒否する ask handler」だけになってしまう。「このフォークはそこに
 * 書いてはならない」を正直に表す形は deny である。
 *
 * 【補足】範囲内なら inner（通常の書き込みチェッカー）に判定を委ねる。つまり範囲内でも
 * 危険パス等の通常チェックは効く（directoryAutoApproveWriteChecker との違い）。
 */
export function directoryScopedWriteChecker(
  inner: HostToolChecker,
  directory: string | readonly string[],
): HostToolChecker {
  const directories = Array.isArray(directory) ? directory : [directory];
  return {
    async check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ) {
      const filePath = absoluteToolPath(input['file_path'], ctx.cwd);
      if (
        !filePath ||
        !directories.some((dir) => isPathInsideDirectory(filePath, dir))
      ) {
        return refuse(
          `Writing is only allowed within ${directories.join(', ')} in this context.`,
          'fork.write.outside_directory.deny',
        );
      }

      return inner.check(input, ctx);
    },
  };
}

/**
 * Allow a read only when its target sits inside one of the given directories.
 * The read-side twin of the write checker: the independent memory fork must
 * not look outside its scoped roots either.
 *
 * 日本語
 * 読み取り対象が指定ディレクトリのいずれかの中にある場合だけ読み取りを許可する。
 * 書き込みチェッカーの読み取り版: 独立メモリフォークは、決められたルートの外を見ることもできない。
 */
export function directoryScopedReadChecker(
  inner: HostToolChecker,
  directory: string | readonly string[],
): HostToolChecker {
  const directories = Array.isArray(directory) ? directory : [directory];
  return {
    async check(
      input: Record<string, unknown>,
      ctx: ToolCheckContext<ToolPermissionReason>,
    ) {
      const filePath = absoluteToolPath(input['file_path'], ctx.cwd);
      if (
        !filePath ||
        !directories.some((dir) => isPathInsideDirectory(filePath, dir))
      ) {
        return refuse(
          `Reading is only allowed within ${directories.join(', ')} in this context.`,
          'fork.read.outside_directory.deny',
        );
      }

      return inner.check(input, ctx);
    },
  };
}

// 【補足】buildForkCheckerMap() の設定。フォークの種類ごとに必要なものだけ指定する。
export interface ForkCheckerMapOptions {
  readonly internalPaths?: InternalPathDeps;
  /** Auto-approve Read, Glob and Grep without a workspace-path check. （Read・Glob・Grep をワークスペースのパスチェックなしで自動承認する） */
  unrestrictedRead?: boolean;
  /** Include a shell checker, narrowed so only read-only commands pass. （読み取り専用コマンドだけ通るよう絞ったシェルチェッカーを含める） */
  readOnlyShell?: boolean;
  /** Include the write checkers, narrowed to this directory. （このディレクトリに限定した書き込みチェッカーを含める） */
  writeDirectory?: string;
  /**
   * Confine reads AND writes to these roots. Stronger than writeDirectory:
   * the fork may not even look outside its roots. The independent memory
   * fork uses it; glob and grep are left out — a confined fork has nothing
   * to search beyond what it can already read.
   *
   * 日本語
   * 読み取りと書き込みの両方をこれらのルートに閉じ込める。writeDirectory より強く、フォークは
   * ルートの外を見ることすらできない。独立メモリフォークが使う。glob と grep は含めない
   * （閉じ込められたフォークには、もともと読める範囲以上に検索するものがない）。
   */
  readWriteDirectories?: readonly string[];
  /** Names the fork in the permission-check log lines. （permission-check ログ行でのフォークの名前） */
  label?: string;
}

/**
 * The whole table a restricted fork runs on.
 *
 * Built here rather than layered over the session's table, because the component
 * refuses any tool the table has no entry for — so a table holding only the
 * fork's tools *is* the fork's allowlist. That turns the old callback's
 * catch-all "anything else is denied" into a structural fact, and it means a tool
 * added to the product later is refused to the fork until someone decides it
 * belongs there.
 *
 * Read, glob and grep are always present: a fork that cannot look at anything
 * has nothing to summarise.
 *
 * 日本語
 * 制限付きフォークが使うチェック表の全体。
 *
 * セッションの表に重ねるのではなくここで一から作るのは、コンポーネントが表にエントリのない
 * ツールをすべて拒否するから。つまりフォークのツールだけを持つ表こそが、フォークの許可リスト
 * （allowlist）になる。これで旧コールバックの「それ以外はすべて拒否」という受け皿が構造上の事実になり、
 * 後からプロダクトに追加されたツールも、誰かがフォークに必要と判断するまでは拒否される。
 *
 * Read・glob・grep は常に含める: 何も見られないフォークには要約するものがない。
 *
 * 【補足】組み立て手順:
 * 1. Read/Glob/Grep を登録（unrestrictedRead なら無条件 allow、そうでなければ通常の読み取りチェック）
 * 2. readOnlyShell なら Bash/PowerShell を読み取り専用版で登録
 * 3. writeDirectory なら WriteFile/Edit をそのディレクトリ限定の自動承認で登録
 * 4. readWriteDirectories なら Glob/Grep を削除し、Read と書き込み系をそのルート限定で上書き登録
 */
export function buildForkCheckerMap(
  options: ForkCheckerMapOptions,
): Map<string, HostToolChecker> {
  const internalPaths = options.internalPaths ?? qwenInternalPathDeps;
  const readToolChecker = createReadToolChecker(internalPaths);
  const writeToolChecker = createWriteToolChecker(internalPaths);
  const map = new Map<string, HostToolChecker>();

  // 模式落定由会话的 `bindMode` 统一完成，fork 表只保留工具级规则与 hook ask。
  // モードによる最終判定はセッションの `bindMode` がまとめて行うので、フォークの表には
  // ツールレベルのルールとフックの ask だけを被せる（checker-registry.ts の register() と同じ構造）。
  const label = options.label ?? 'fork';
  const register = (name: string, checker: HostToolChecker): void => {
    map.set(
      name,
      withReadProbe(
        withCheckLog(
          `${label} ${name}`,
          withHookAsk(withToolLevelRules(name, checker)),
        ),
        withToolLevelRules(name, checker),
      ),
    );
  };

  // Read, glob and grep are otherwise always present: a fork that cannot look
  // at anything has nothing to summarise.
  // （readWriteDirectories 指定時を除き）Read・glob・grep は常に含める: 何も見られないフォークには
  // 要約するものがない。
  for (const name of [READ_FILE_TOOL_NAME, GLOB_TOOL_NAME, GREP_TOOL_NAME]) {
    register(
      name,
      options.unrestrictedRead ? unrestrictedReadChecker() : readToolChecker,
    );
  }

  if (options.readOnlyShell) {
    register(SHELL_TOOL_NAME, readOnlyShellChecker('bash', internalPaths));
    register(
      POWERSHELL_TOOL_NAME,
      readOnlyShellChecker('powershell', internalPaths),
    );
  }

  if (options.writeDirectory) {
    for (const name of [WRITE_FILE_TOOL_NAME, EDIT_TOOL_NAME]) {
      register(name, directoryAutoApproveWriteChecker(options.writeDirectory));
    }
  }

  if (options.readWriteDirectories?.length) {
    // Confined roots supersede the open reading set above: reads narrow to the
    // roots and glob/grep disappear — a confined fork does not search.
    // 閉じ込め用のルートは、上で登録した開かれた読み取り設定より優先する: 読み取りはルート内に
    // 絞られ、glob/grep は消える（閉じ込められたフォークは検索しない）。
    map.delete(GLOB_TOOL_NAME);
    map.delete(GREP_TOOL_NAME);
    register(
      READ_FILE_TOOL_NAME,
      directoryScopedReadChecker(readToolChecker, options.readWriteDirectories),
    );
    for (const name of [
      WRITE_FILE_TOOL_NAME,
      EDIT_TOOL_NAME,
      NOTEBOOK_EDIT_TOOL_NAME,
    ]) {
      register(
        name,
        directoryScopedWriteChecker(
          writeToolChecker,
          options.readWriteDirectories,
        ),
      );
    }
  }

  return map;
}
