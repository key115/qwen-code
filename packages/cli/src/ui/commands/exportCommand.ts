/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  type CommandContext,
  type SlashCommand,
  type MessageActionReturn,
  CommandKind,
} from './types.js';
import {
  createDebugLogger,
  isSubpath,
  SessionService,
  type ToolArtifact,
} from '@qwen-code/qwen-code-core';
import { toCanonicalWorkspaceArtifactPath } from '@qwen-code/qwen-code-core/utils/workspace-artifact-path.js';
import { generateExportFilename } from '../utils/export/utils.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/export [md|html|json|jsonl] [path]` の定義。
// 現在のセッションの会話履歴をファイルに書き出す（サブコマンド省略時は HTML）。
// 処理の流れ（exportSessionAction）:
// 1. 出力先ディレクトリを決める（引数 path は cwd からの相対。既定は cwd 直下）。
// 2. 出力先が cwd（プロジェクトの作業ディレクトリ）の外なら拒否する。シンボリックリンク経由の脱出も
//    realpath で検出する（3 段階の検証。下記参照）。
// 3. SessionService でディスク上のセッション記録を読み込み、packages/cli/src/ui/utils/export/ の
//    collectSessionData()/normalizeSessionData() で正規化し、形式ごとの変換関数で文字列にする。
// 4. 所有者のみ読み書きできる権限（0o600）でファイルを書き込む。ACP モードでは成果物（artifact）情報も返す。
// ユーザー向けメッセージの多くは t() で翻訳されず英語固定になっている。

// 【補足】出力形式の定義。format は export/index.js から動的に取り出す変換関数の名前
// （文字列リテラルのユニオン型なので、存在しない関数名は型エラーになる）。
type ExportFormat = {
  extension: string;
  displayName: string;
  mimeType: string;
  format: 'toMarkdown' | 'toHtml' | 'toJson' | 'toJsonl';
};

const EXPORT_DIR_OUT_OF_CWD =
  'Export directory must be within the project working directory.';

const debugLogger = createDebugLogger('EXPORT_COMMAND');

// 【補足】出力先の種類。'default' は cwd 直下（引数なし、または cwd と同じ場所を指定）、
// 'custom' は引数で別のディレクトリを指定した場合（必要ならディレクトリを作成する）。
type ExportOutputDirKind = 'default' | 'custom';

type ExportTargetContext = {
  outputDir: string;
  resolvedCwd: string;
};

// 【補足】`A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型。Java の継承に近いが、
// 型の合成として表現する。displayPath はユーザーへ表示するパス（既定の出力先ならファイル名のみ、
// 引数で指定した場合は「指定した文字列 + ファイル名」。絶対パスを指定すれば絶対パスになる）。
type ExportTarget = ExportTargetContext & {
  filepath: string;
  displayPath: string;
  outputDirKind: ExportOutputDirKind;
  isInsideCwd: boolean;
};

function formatExportTargetContext(target: ExportTargetContext): string {
  return `target: "${target.outputDir}", cwd: "${target.resolvedCwd}"`;
}

function formatMissingCwdError(resolvedCwd: string): string {
  return (
    `Cannot resolve any existing ancestor within cwd: ${resolvedCwd}. ` +
    'This usually means the project working directory has been deleted ' +
    'or is on an unmounted filesystem.'
  );
}

// 【補足】引数から出力先を計算する（ファイルシステムには触れない純粋な計算）。
// isSubpath() による判定はこの時点では文字列上の判定で、シンボリックリンクは考慮しない。
// ファイル名は generateExportFilename()（日時入りの名前）で生成する。
function resolveExportTarget(
  cwd: string,
  args: string,
  extension: string,
): ExportTarget {
  const filename = generateExportFilename(extension);
  const outputDirArg = args.trim();
  const resolvedCwd = path.resolve(cwd);
  const outputDir = outputDirArg
    ? path.resolve(resolvedCwd, outputDirArg)
    : resolvedCwd;
  const filepath = path.join(outputDir, filename);
  const isDefaultOutputDir = outputDir === resolvedCwd;
  const isInsideCwd = isSubpath(resolvedCwd, outputDir);
  const outputDirKind: ExportOutputDirKind =
    outputDirArg && !isDefaultOutputDir ? 'custom' : 'default';

  return {
    filepath,
    outputDir,
    displayPath: isDefaultOutputDir
      ? filename
      : path.join(outputDirArg, filename),
    resolvedCwd,
    outputDirKind,
    isInsideCwd,
  };
}

// 【補足】出力先ディレクトリと cwd の両方を realpath（シンボリックリンクを解決した実パス）に変換し、
// 出力先が実際に cwd 配下にあるかを確認する。出力先が存在しない（ENOENT）場合はエラーメッセージを返す。
// 問題なければ undefined を返す。それ以外の例外は呼び出し元へ投げ直す。
async function validateExportTargetWithinCwd(
  target: ExportTargetContext,
): Promise<MessageActionReturn | undefined> {
  debugLogger.debug(
    'Validating export target realpath:',
    formatExportTargetContext(target),
  );

  let realCwd: string;
  let realOutputDir: string;
  try {
    [realCwd, realOutputDir] = await Promise.all([
      fs.realpath(target.resolvedCwd),
      fs.realpath(target.outputDir),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      debugLogger.debug(
        'Export target realpath validation failed: missing path',
        formatExportTargetContext(target),
      );
      return {
        type: 'message',
        messageType: 'error',
        content: `Export target directory is not accessible (path does not exist; ${formatExportTargetContext(
          target,
        )}).`,
      };
    }
    throw error;
  }

  if (!isSubpath(realCwd, realOutputDir)) {
    debugLogger.debug('Export target realpath escaped cwd:', {
      realCwd,
      realOutputDir,
      target,
    });
    return {
      type: 'message',
      messageType: 'error',
      content: `${EXPORT_DIR_OUT_OF_CWD} (target path resolves outside cwd via symlink; ${formatExportTargetContext(
        target,
      )})`,
    };
  }

  return undefined;
}

// 【補足】まだ存在しない出力先（これから mkdir するもの）について、cwd 配下で最も近い既存の祖先
// ディレクトリを親方向へたどって探し、その realpath を返す。cwd 自体も見つからなければ例外。
// 例: cwd=/p、outputDir=/p/a/b（/p/a は既存、b は未作成）→ realpath('/p/a') を返す。
async function realpathNearestExisting(
  outputDir: string,
  resolvedCwd: string,
): Promise<string> {
  let currentPath = outputDir;

  debugLogger.debug('Resolving nearest existing export parent:', {
    outputDir,
    resolvedCwd,
  });

  while (isSubpath(resolvedCwd, currentPath)) {
    try {
      const realCurrentPath = await fs.realpath(currentPath);
      debugLogger.debug('Resolved nearest existing export parent:', {
        currentPath,
        realCurrentPath,
      });
      return realCurrentPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.debug('Failed to resolve existing export parent:', error);
        throw error;
      }
      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) {
        break;
      }
      currentPath = parentPath;
    }
  }

  throw new Error(formatMissingCwdError(resolvedCwd));
}

// 【補足】'custom' の出力先用の初期検証。出力先がまだ無くてもよいので、最も近い既存の祖先が
// シンボリックリンク経由で cwd の外を指していないかを確認する。
async function validateExistingExportParentWithinCwd(
  target: ExportTargetContext,
): Promise<MessageActionReturn | undefined> {
  debugLogger.debug(
    'Validating existing export parent realpath:',
    formatExportTargetContext(target),
  );

  let realCwd: string;
  try {
    realCwd = await fs.realpath(target.resolvedCwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(formatMissingCwdError(target.resolvedCwd));
    }
    throw error;
  }

  const realExistingParent = await realpathNearestExisting(
    target.outputDir,
    target.resolvedCwd,
  );

  if (!isSubpath(realCwd, realExistingParent)) {
    debugLogger.debug('Existing export parent escaped cwd:', {
      realCwd,
      realExistingParent,
      target,
    });
    return {
      type: 'message',
      messageType: 'error',
      content: `${EXPORT_DIR_OUT_OF_CWD} (parent path resolves outside cwd via symlink; ${formatExportTargetContext(
        target,
      )})`,
    };
  }

  return undefined;
}

// 【補足】全形式で共通のエクスポート処理本体（ファイル冒頭の説明を参照）。
// 戻り値は常に MessageActionReturn（成功・失敗とも UI にメッセージを表示する）。
async function exportSessionAction(
  context: CommandContext,
  args: string,
  exportFormat: ExportFormat,
): Promise<MessageActionReturn> {
  const { services } = context;
  const { config } = services;

  if (!config) {
    return {
      type: 'message',
      messageType: 'error',
      content: 'Configuration not available.',
    };
  }

  const cwd = config.getWorkingDir() || config.getProjectRoot();
  if (!cwd) {
    return {
      type: 'message',
      messageType: 'error',
      content: 'Could not determine current working directory.',
    };
  }

  const target = resolveExportTarget(cwd, args, exportFormat.extension);
  const targetFilepath = target.filepath;
  debugLogger.debug('Resolved export target:', {
    format: exportFormat.displayName,
    cwd,
    outputDirArg: args.trim(),
    outputDir: target.outputDir,
    outputDirKind: target.outputDirKind,
    filepath: target.filepath,
  });

  if (!target.isInsideCwd) {
    debugLogger.debug(
      'Export target rejected before realpath validation:',
      formatExportTargetContext(target),
    );
    return {
      type: 'message',
      messageType: 'error',
      content: `${EXPORT_DIR_OUT_OF_CWD} (target path is outside cwd; ${formatExportTargetContext(
        target,
      )})`,
    };
  }

  // Three-phase directory validation closes symlink-swap windows:
  // 1. Initial: validate the target or nearest existing parent before work.
  // 2. Post-mkdir: verify mkdir did not follow a symlink outside cwd.
  // 3. Pre-write: verify the target was not swapped before writeFile.
  //
  // 日本語
  // 3 段階のディレクトリ検証で、シンボリックリンクのすり替えが起こり得る隙間を塞ぐ:
  // 1. 初期: 作業を始める前に、出力先または最も近い既存の親を検証する。
  // 2. mkdir 後: mkdir が cwd の外へのシンボリックリンクをたどっていないか確認する。
  // 3. 書き込み前: writeFile の前に出力先がすり替えられていないか確認する。
  // 【補足】検証と書き込みの間に他プロセスがパスを差し替える TOCTOU（time-of-check to time-of-use）
  // 攻撃への対策。実装上は 2 と 3 を書き込み直前の 1 回の validateExportTargetWithinCwd() で兼ねている。
  try {
    const initialValidationError =
      target.outputDirKind === 'custom'
        ? await validateExistingExportParentWithinCwd(target)
        : await validateExportTargetWithinCwd(target);
    if (initialValidationError) {
      return initialValidationError;
    }
    debugLogger.debug('Export target validation passed:', {
      format: exportFormat.displayName,
      outputDir: target.outputDir,
      outputDirKind: target.outputDirKind,
    });

    // Load the current session using the current session ID
    // 現在のセッション ID を使って現在のセッションを読み込む
    // 【補足】メモリー上の履歴ではなく、ディスクに記録されたセッション（chats 配下の記録）から読む。
    // worktreeRoot は git worktree で動いている場合のセッション保存場所の解決に使う【推測】。
    const sessionService = new SessionService(cwd, {
      worktreeRoot: config.getWorktreeRoot?.(),
    });
    const sessionId = config.getSessionId();
    debugLogger.debug('Loading session for export:', { sessionId, cwd });
    const sessionData = await sessionService.loadSession(sessionId);

    if (!sessionData) {
      debugLogger.debug('No active session found for export:', {
        sessionId,
        cwd,
      });
      return {
        type: 'message',
        messageType: 'error',
        content: 'No active session found to export.',
      };
    }

    const { conversation } = sessionData;

    // 【補足】エクスポート用モジュールは動的 import（`await import(...)`）で必要になったときだけ読み込む
    // （起動時の読み込みコストを避けるため【推測】）。`[exportFormat.format]: format` は計算プロパティ名を使った
    // 分割代入で、'toHtml' などの名前の関数を変数 format として取り出している。
    const {
      collectSessionData,
      normalizeSessionData,
      [exportFormat.format]: format,
    } = await import('../utils/export/index.js');

    // Collect and normalize export data (SSOT)
    // エクスポートデータを収集・正規化する（SSOT: 唯一の情報源。全形式がこの正規化データを使う）
    const exportData = await collectSessionData(conversation, config);
    const normalizedData = normalizeSessionData(
      exportData,
      conversation.messages,
      config,
    );

    // Required for the same reason as `ExportFormatDefinition.render` in
    // serve/server/session-export.ts: HTML projects from the original records,
    // and the remaining formatters ignore this argument.
    // serve/server/session-export.ts の `ExportFormatDefinition.render` と同じ理由で必要。
    // HTML は元の記録から投影して作るためで、他のフォーマッターはこの引数を無視する。
    const content = format(normalizedData, conversation.messages);

    if (target.outputDirKind === 'custom') {
      try {
        debugLogger.debug('Creating export directory:', {
          outputDir: target.outputDir,
        });
        // 【補足】0o700 は所有者のみアクセス可能なディレクトリ権限（会話内容を他ユーザーに見せないため）。
        await fs.mkdir(target.outputDir, { recursive: true, mode: 0o700 });
      } catch (error) {
        debugLogger.debug('Failed to create export directory:', error);
        return {
          type: 'message',
          messageType: 'error',
          content: `Failed to create export directory "${target.outputDir}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    }

    try {
      const writeValidationError = await validateExportTargetWithinCwd(target);
      if (writeValidationError) {
        return writeValidationError;
      }
    } catch (error) {
      debugLogger.debug('Export path validation failed before write:', error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Export path validation failed: ${error instanceof Error ? error.message : String(error)} (${exportFormat.displayName} target: "${targetFilepath}")`,
      };
    }

    try {
      debugLogger.debug('Writing export file:', {
        format: exportFormat.displayName,
        filepath: target.filepath,
      });
      await fs.writeFile(target.filepath, content, {
        encoding: 'utf-8',
        mode: 0o600,
      });
      // 【補足】writeFile の mode は新規作成時にしか適用されず、umask の影響も受けるため、
      // 既存ファイルの上書き時も含めて chmod で 0o600 に締め直す。失敗してもエクスポート自体は成功扱い。
      await fs.chmod(target.filepath, 0o600).catch((error) => {
        debugLogger.debug('Failed to tighten export file permissions:', error);
      });
    } catch (error) {
      debugLogger.debug('Failed to write export file:', error);
      return {
        type: 'message',
        messageType: 'error',
        content: `Failed to export session: ${error instanceof Error ? error.message : String(error)} (${exportFormat.displayName} target: "${targetFilepath}")`,
      };
    }

    debugLogger.debug('Session export completed:', {
      format: exportFormat.displayName,
      filepath: target.filepath,
    });
    // 【補足】ACP モードでは、クライアント（IDE 等）が成果物を開けるよう、ワークスペース基準の正規パスを持つ
    // artifact 情報を返す。cwd の外に解決された場合などは null になり artifact を付けない。
    // `...(cond ? { artifacts } : {})` は条件付きでプロパティを追加するスプレッド構文の定型。
    const workspacePath =
      context.executionMode === 'acp'
        ? toCanonicalWorkspaceArtifactPath(
            target.filepath,
            config.getTargetDir(),
            config.getWorktreeRoot?.(),
          )
        : null;
    const artifacts: ToolArtifact[] = workspacePath
      ? [
          {
            kind: exportFormat.extension === 'html' ? 'html' : 'file',
            storage: 'workspace',
            title: path.basename(target.filepath),
            workspacePath,
            mimeType: exportFormat.mimeType,
            sizeBytes: Buffer.byteLength(content, 'utf-8'),
          },
        ]
      : [];
    return {
      type: 'message',
      messageType: 'info',
      content: `Session exported to ${exportFormat.displayName}: ${target.displayPath}`,
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  } catch (error) {
    debugLogger.debug('Session export failed:', {
      format: exportFormat.displayName,
      target,
      error,
    });
    return {
      type: 'message',
      messageType: 'error',
      content: `Failed to export session: ${
        error instanceof Error ? error.message : String(error)
      } (${exportFormat.displayName})`,
    };
  }
}

/**
 * Action for the 'md' subcommand - exports session to markdown.
 *
 * 日本語
 * 'md' サブコマンドの action。セッションを Markdown 形式でエクスポートする。
 */
async function exportMarkdownAction(
  context: CommandContext,
  args: string,
): Promise<MessageActionReturn> {
  return exportSessionAction(context, args, {
    extension: 'md',
    displayName: 'markdown',
    mimeType: 'text/markdown; charset=utf-8',
    format: 'toMarkdown',
  });
}

/**
 * Action for the 'html' subcommand - exports session to HTML.
 *
 * 日本語
 * 'html' サブコマンドの action。セッションを HTML 形式でエクスポートする。
 */
async function exportHtmlAction(
  context: CommandContext,
  args: string,
): Promise<MessageActionReturn> {
  return exportSessionAction(context, args, {
    extension: 'html',
    displayName: 'HTML',
    mimeType: 'text/html; charset=utf-8',
    format: 'toHtml',
  });
}

/**
 * Action for the 'json' subcommand - exports session to JSON.
 *
 * 日本語
 * 'json' サブコマンドの action。セッションを JSON 形式でエクスポートする。
 */
async function exportJsonAction(
  context: CommandContext,
  args: string,
): Promise<MessageActionReturn> {
  return exportSessionAction(context, args, {
    extension: 'json',
    displayName: 'JSON',
    mimeType: 'application/json; charset=utf-8',
    format: 'toJson',
  });
}

/**
 * Action for the 'jsonl' subcommand - exports session to JSONL.
 *
 * 日本語
 * 'jsonl' サブコマンドの action。セッションを JSONL 形式（1 行に 1 メッセージの JSON）でエクスポートする。
 */
async function exportJsonlAction(
  context: CommandContext,
  args: string,
): Promise<MessageActionReturn> {
  return exportSessionAction(context, args, {
    extension: 'jsonl',
    displayName: 'JSONL',
    mimeType: 'application/jsonl; charset=utf-8',
    format: 'toJsonl',
  });
}

/**
 * Main export command with subcommands.
 *
 * 日本語
 * サブコマンドを持つメインの export コマンド。
 * 【補足】サブコマンドを省略した `/export [path]` は HTML 形式でエクスポートする（action: exportHtmlAction）。
 */
export const exportCommand: SlashCommand = {
  name: 'export',
  get description() {
    return t('Export current session message history to a file');
  },
  argumentHint: '[md|html|json|jsonl] [path]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: exportHtmlAction,
  subCommands: [
    {
      name: 'html',
      get description() {
        return t('Export session to HTML format');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: exportHtmlAction,
    },
    {
      name: 'md',
      get description() {
        return t('Export session to markdown format');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: exportMarkdownAction,
    },
    {
      name: 'json',
      get description() {
        return t('Export session to JSON format');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: exportJsonAction,
    },
    {
      name: 'jsonl',
      get description() {
        return t('Export session to JSONL format (one message per line)');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: exportJsonlAction,
    },
  ],
};
