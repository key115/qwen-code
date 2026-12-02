/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/summary [path]` コマンドの定義。現在の会話履歴を LLM に要約させ、
// プロジェクト要約の Markdown（既定は .qwen/PROJECT_SUMMARY.md）として保存する。
// 保存した要約は次回起動時の「おかえりなさい」機能（packages/cli/src/ui/hooks/useWelcomeBack.ts）や
// packages/core/src/utils/projectSummary.ts から読まれ、作業の再開に使われる。
// 処理の流れ: 1. 履歴の検証 → 2. 保存先パスの解決と安全性チェック（LLM 呼び出し前）
//   → 3. runSideQuery() で要約生成（メイン会話とは別の単発 LLM 呼び出し）→ 4. 書き込み直前に再チェックして保存。
// 任意のパスを指定できるため、シンボリックリンク経由でプロジェクト外へ書き込む攻撃や、
// 既存ファイル（package.json など）の誤上書きを防ぐ検査がこのファイルの大部分を占める。
// 実行モード（interactive / non_interactive / acp）ごとに進捗・結果の返し方が異なる。

import * as fsPromises from 'fs/promises';
import path from 'path';
import {
  type SlashCommand,
  CommandKind,
  type SlashCommandActionReturn,
} from './types.js';
import {
  getProjectSummaryPrompt,
  isSubpath,
  resolvePath,
  runSideQuery,
} from '@qwen-code/qwen-code-core';
import {
  appendAutoMemoryContext,
  withoutAutoMemorySnapshots,
} from '@qwen-code/qwen-code-core/memory/request-context.js';
import type { HistoryItemSummary } from '../types.js';
import { t } from '../../i18n/index.js';

// Resolves the real path of the nearest existing ancestor of targetPath. The
// target file itself usually does not exist yet, but a symlinked parent
// directory can still point outside the project root, so the ancestor must be
// resolved to detect that. Unlike the realpathNearestExisting copies in
// exportCommand.ts/statsCommand.ts, this one does not guard the upward walk
// itself (they loop while isSubpath(cwd, currentPath) and throw on escape);
// every call site here must check containment on the returned path.
//
// 日本語
// targetPath の、存在する最も近い祖先の実パス（realpath）を解決する。対象ファイル自体はたいていまだ
// 存在しないが、シンボリックリンクになっている親ディレクトリがプロジェクトルートの外を指している可能性は
// あるので、それを検出するには祖先を解決する必要がある。exportCommand.ts/statsCommand.ts にある
// realpathNearestExisting の複製とは違い、この版は上方向へたどる処理自体を保護しない（あちらは
// isSubpath(cwd, currentPath) の間だけループし、外に出たら例外を投げる）。そのため、ここでの呼び出し箇所は
// すべて、返されたパスに対して包含チェックを行わなければならない。
// 【補足】例: /proj/docs/new/a.md が存在しなければ /proj/docs/new → /proj/docs と親へさかのぼり、
// 最初に存在したパスの realpath を返す。ルートまで達したらそのまま返す。
const realpathNearestExisting = async (targetPath: string): Promise<string> => {
  let currentPath = targetPath;
  for (;;) {
    try {
      return await fsPromises.realpath(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) {
        return currentPath;
      }
      currentPath = parentPath;
    }
  }
};

// Follows the full symlink chain at filePath (with cycle detection) and
// verifies the final target is contained within realProjectRoot. A broken
// chain whose terminal target is absent still resolves via
// realpathNearestExisting, catching multi-hop escapes.
//
// 日本語
// filePath にあるシンボリックリンクの連鎖を最後までたどり（循環検出付き）、最終的なリンク先が
// realProjectRoot の内側にあることを検証する。終端のリンク先が存在しない壊れた連鎖でも
// realpathNearestExisting で解決するので、複数段のリンクを経由した脱出も検出できる。
// 【補足】lstat はリンク自体の情報を返す（stat はリンク先をたどる）。readlink でリンク先を 1 段ずつ読み、
// 相対パスならリンクの置かれたディレクトリ基準で解決する。同じパスを 2 回見たら循環とみなしてエラー。
const assertLeafNotSymlinkEscape = async (
  filePath: string,
  realProjectRoot: string,
): Promise<void> => {
  let current = filePath;
  const seen = new Set<string>();
  for (;;) {
    const linkStat = await fsPromises.lstat(current).catch(() => null);
    if (!linkStat?.isSymbolicLink()) break;
    if (seen.has(current)) {
      throw new Error(t('Summary path must be within the project root.'));
    }
    seen.add(current);
    const linkTarget = await fsPromises.readlink(current);
    current = path.isAbsolute(linkTarget)
      ? linkTarget
      : path.resolve(path.dirname(current), linkTarget);
  }
  const realTarget = await realpathNearestExisting(current);
  if (!isSubpath(realProjectRoot, realTarget)) {
    throw new Error(t('Summary path must be within the project root.'));
  }
};

// Static footer prefix shared by the writer (saveSummaryToDisk) and the
// detector below, kept in one place so the two cannot drift apart.
// 日本語: 書き込み側（saveSummaryToDisk）と下の判定側で共有する固定のフッター接頭辞。
// 両者がずれないよう 1 か所にまとめている。
const SUMMARY_FOOTER_PREFIX = '\n---\n\n## Summary Metadata\n**Update time**: ';

const buildSummaryFooter = (timestamp: string): string =>
  `${SUMMARY_FOOTER_PREFIX}${timestamp}\n`;

// Reads only the file tail: the footer always lives in the last ~90 bytes, so
// a mistyped multi-GB path is not loaded fully into memory just to test for it.
// 日本語: ファイルの末尾だけを読む。フッターは常に最後の約 90 バイトにあるので、打ち間違いで
// 数 GB のファイルを指定しても、判定のためだけに全体をメモリへ読み込まずに済む。
// 【補足】既定では末尾 4096 バイトを読む。ファイルハンドルは finally で必ず閉じる。
const readSummaryTail = async (p: string, bytes = 4096): Promise<string> => {
  const handle = await fsPromises.open(p, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, size - length));
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
};

// Built from the same prefix the writer emits (escaped so the literal `**` is
// not read as a quantifier) and anchored to end-of-file, so a document that
// merely embeds a sample footer is not mistaken for a generated summary and
// clobbered.
//
// 日本語
// 書き込み側が出力するのと同じ接頭辞から組み立て（リテラルの `**` が正規表現の量指定子と解釈されないよう
// エスケープする）、ファイル末尾にアンカーする。これにより、見本のフッターを本文に含むだけの文書を
// 生成済み要約と誤認して上書き（clobber）することがない。
// 【補足】判定前に CRLF を LF に正規化しているので、Windows 改行のファイルでも一致する。
const isGeneratedSummary = (content: string): boolean =>
  new RegExp(
    `${SUMMARY_FOOTER_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*\\n?$`,
  ).test(content.replace(/\r\n/g, '\n'));

export const summaryCommand: SlashCommand = {
  name: 'summary',
  get description() {
    return t(
      'Generate a project summary and save it to .qwen/PROJECT_SUMMARY.md',
    );
  },
  argumentHint: '[path]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context, args): Promise<SlashCommandActionReturn> => {
    const { config } = context.services;
    const { ui } = context;
    // 【補足】executionMode が未設定（古い呼び出し経路など）の場合は対話モードとして扱う。
    const executionMode = context.executionMode ?? 'interactive';
    const abortSignal = context.abortSignal;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const llmClient = config.getLlmClient();
    if (!llmClient) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('No chat client available to generate summary.'),
      };
    }

    // Check if already generating summary (interactive UI only)
    // 既に要約を生成中かどうかを確認する（対話 UI のみ。保留中アイテムがあれば生成中とみなす）。
    if (executionMode === 'interactive' && ui.pendingItem) {
      ui.addItem(
        {
          type: 'error' as const,
          text: t(
            'Already generating summary, wait for previous request to complete',
          ),
        },
        Date.now(),
      );
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Already generating summary, wait for previous request to complete',
        ),
      };
    }

    const getChatHistory = () => {
      const chat = llmClient.getChat();
      return chat.getHistoryShallow();
    };

    // 【補足】履歴が 2 件以下なら要約する会話が無いとみなす。【推測】起動時に core の getInitialChatHistory() が
    // 入れる環境コンテキストのやり取り（user/model の 1 往復）だけの状態を除外するため。
    const validateChatHistory = (
      history: ReturnType<typeof getChatHistory>,
    ) => {
      if (history.length <= 2) {
        throw new Error(t('No conversation found to summarize.'));
      }
    };

    const generateSummaryMarkdown = async (
      history: ReturnType<typeof getChatHistory>,
    ): Promise<string> => {
      // Build the conversation context for summary generation
      // 要約生成用の会話コンテキストを組み立てる（自動メモリのスナップショットは除外し、role と parts だけを残す）。
      const conversationContext = withoutAutoMemorySnapshots(history).map(
        (message) => ({
          role: message.role,
          parts: message.parts,
        }),
      );

      // Carry over the main session's system instruction. Without this the
      // model sees only chat history + the summary prompt, losing the coding-
      // assistant role, project context, and user memory. The chat sets it
      // as a string (see LlmClient.getMainSessionSystemInstruction).
      //
      // 日本語
      // メインセッションのシステム指示（system instruction）を引き継ぐ。これが無いとモデルには会話履歴と
      // 要約用プロンプトしか見えず、コーディングアシスタントとしての役割、プロジェクトの文脈、ユーザーメモリが
      // 失われる。チャットはこれを文字列として設定している（LlmClient.getMainSessionSystemInstruction を参照）。
      const rawSystemInstruction = llmClient
        .getChat()
        .getGenerationConfig().systemInstruction;
      const chatSystemInstruction =
        typeof rawSystemInstruction === 'string'
          ? rawSystemInstruction
          : undefined;

      const result = await runSideQuery(config, {
        purpose: 'project-summary',
        skipOutputLanguagePreference: true,
        model: config.getModel(),
        systemInstruction: chatSystemInstruction,
        // The inherited system instruction carries the memory policy, which
        // promises the catalog at the request tail. This side query bypasses
        // LlmChat, so append the catalog here.
        // 日本語: 引き継いだシステム指示にはメモリ方針が含まれており、リクエストの末尾にカタログ（自動メモリの
        // 一覧）を付けると約束している。このサイドクエリは LlmChat を経由しないので、ここで自分で付け加える。
        contents: appendAutoMemoryContext(
          [
            ...conversationContext,
            {
              role: 'user',
              parts: [
                {
                  text: getProjectSummaryPrompt(),
                },
              ],
            },
          ],
          config.getAutoMemoryContext(),
        ),
        abortSignal: abortSignal ?? new AbortController().signal,
      });

      if (!result.text) {
        throw new Error(
          t(
            'Failed to generate summary - no text content received from LLM response',
          ),
        );
      }

      return result.text;
    };

    // 【補足】保存先を決め、LLM を呼ぶ前に安全性を検査する（失敗なら例外）。戻り値:
    // - summaryPath: 実際に書き込む絶対パス
    // - filePathForDisplay: 表示用パス（相対指定ならプロジェクトルートからの相対、区切りは '/'）
    // - isDefaultTarget: 既定の .qwen/PROJECT_SUMMARY.md かどうか（上書きガードを省略する）
    // - realProjectRoot: シンボリックリンク解決後のプロジェクトルート（書き込み直前の再検査に使う）
    const resolveSummaryTarget = async (): Promise<{
      summaryPath: string;
      filePathForDisplay: string;
      isDefaultTarget: boolean;
      realProjectRoot: string;
    }> => {
      const projectRoot = config.getProjectRoot();
      const defaultSummaryPath = path.join(
        projectRoot,
        '.qwen',
        'PROJECT_SUMMARY.md',
      );
      const customPath = args?.trim();

      if (!customPath) {
        // The default target always overwrites: regenerating the summary is
        // the command's purpose, and .qwen/PROJECT_SUMMARY.md is a generated
        // artifact — not user prose the overwrite guard protects.
        //
        // 日本語
        // 既定の保存先は常に上書きする。要約を作り直すことがこのコマンドの目的であり、
        // .qwen/PROJECT_SUMMARY.md は生成物であって、上書きガードで守るべきユーザーの文章ではないから。
        return {
          summaryPath: defaultSummaryPath,
          filePathForDisplay: '.qwen/PROJECT_SUMMARY.md',
          isDefaultTarget: true,
          realProjectRoot: await fsPromises.realpath(projectRoot),
        };
      }

      // resolvePath expands a leading ~ so the path is honest before the
      // containment check rejects it, instead of creating a literal "~" dir.
      // 日本語: resolvePath は先頭の ~ をホームディレクトリに展開する。これにより、文字どおりの "~" という
      // ディレクトリを作ってしまうのではなく、正しいパスに対して包含チェックが働き、外部なら拒否される。
      const resolved = resolvePath(projectRoot, customPath);

      if (!isSubpath(projectRoot, resolved)) {
        throw new Error(t('Summary path must be within the project root.'));
      }

      // A lexical check cannot see through symlinks: a link inside the project
      // root may point outside it. Re-check containment on the real paths.
      // 日本語: 字面だけの検査ではシンボリックリンクの先が見えない。プロジェクトルート内のリンクが外部を
      // 指している可能性があるので、実パスで包含関係を再検査する。
      const realProjectRoot = await fsPromises.realpath(projectRoot);

      await assertLeafNotSymlinkEscape(resolved, realProjectRoot);

      const realResolved = await realpathNearestExisting(resolved);
      if (!isSubpath(realProjectRoot, realResolved)) {
        throw new Error(t('Summary path must be within the project root.'));
      }

      // 【補足】末尾が区切り文字（例: `docs/`）ならディレクトリ指定とみなし、その中の PROJECT_SUMMARY.md に保存する。
      // 区切りで終わるのに既存ファイルを指している場合は矛盾なのでエラー。
      const hasTrailingSep =
        customPath.endsWith('/') || customPath.endsWith(path.sep);
      const resolvedStat = await fsPromises.stat(resolved).catch(() => null);
      if (hasTrailingSep && resolvedStat?.isFile()) {
        throw new Error(
          t(
            'Summary path ends with a separator but is an existing file: {{path}}',
            { path: customPath },
          ),
        );
      }
      const isDir = hasTrailingSep || (resolvedStat?.isDirectory() ?? false);

      const summaryPath = isDir
        ? path.join(resolved, 'PROJECT_SUMMARY.md')
        : resolved;

      // The appended filename may itself be a symlink escaping the project
      // root (e.g. a malicious repo tracks docs/PROJECT_SUMMARY.md -> /etc/
      // passwd). Re-check the leaf after the join.
      // 日本語: 付け足したファイル名自体が、プロジェクトルート外へ抜けるシンボリックリンクの場合がある
      // （例: 悪意あるリポジトリが docs/PROJECT_SUMMARY.md -> /etc/passwd を管理している）。
      // 結合後に末端（leaf）を再検査する。
      if (isDir) {
        await assertLeafNotSymlinkEscape(summaryPath, realProjectRoot);
      }

      const filePathForDisplay = (
        path.isAbsolute(customPath)
          ? summaryPath
          : path.relative(projectRoot, summaryPath)
      ).replaceAll(path.sep, '/');

      // Compute the default-target flag before the guards so an explicitly
      // spelled default path (`.qwen/PROJECT_SUMMARY.md` or `.qwen/`) is
      // treated as the default target for the overwrite guard and always
      // overwrites. Unlike the no-arg command, a spelled path still runs the
      // custom-path symlink containment checks.
      //
      // 日本語
      // 既定ターゲットかどうかのフラグはガードより前に計算する。これにより、既定のパスを明示的に書いた場合
      // （`.qwen/PROJECT_SUMMARY.md` や `.qwen/`）も上書きガード上は既定ターゲットとして扱われ、常に上書きされる。
      // ただし引数なしのコマンドとは違い、明示したパスにはカスタムパス用のシンボリックリンク包含チェックが走る。
      const isDefaultTarget = summaryPath === defaultSummaryPath;

      const existingStat = await fsPromises.stat(summaryPath).catch(() => null);

      // Reject an existing directory at the leaf (e.g. `/summary docs` where
      // docs/PROJECT_SUMMARY.md is itself a directory) before the LLM call,
      // instead of surfacing a raw EISDIR only at write time.
      // 日本語: 末端に既存のディレクトリがある場合（例: `/summary docs` で docs/PROJECT_SUMMARY.md 自体が
      // ディレクトリ）は、書き込み時に生の EISDIR エラーを出すのではなく、LLM 呼び出しより前に拒否する。
      if (existingStat?.isDirectory()) {
        throw new Error(
          t('Summary path resolves to an existing directory: {{path}}', {
            path: filePathForDisplay,
          }),
        );
      }

      // For any non-default path, refuse to clobber a pre-existing file that is
      // not a generated summary (e.g. a mistyped `package.json`). A generated
      // summary carries a `## Summary Metadata` footer, so regenerating one is
      // allowed.
      // 日本語: 既定以外のパスでは、生成済み要約ではない既存ファイル（例: 打ち間違えた `package.json`）を
      // 上書きしない。生成済み要約には `## Summary Metadata` のフッターが付いているので、それを作り直すのは許可する。
      if (!isDefaultTarget && existingStat?.isFile() && existingStat.size > 0) {
        const existing = await readSummaryTail(summaryPath).catch(() => '');
        if (!isGeneratedSummary(existing)) {
          throw new Error(
            t(
              'Summary path already exists and is not a generated summary: {{path}}',
              { path: filePathForDisplay },
            ),
          );
        }
      }

      return {
        summaryPath,
        filePathForDisplay,
        isDefaultTarget,
        realProjectRoot,
      };
    };

    // 【補足】要約本文の末尾にフッター（更新時刻）を付けてディスクへ書き込む。LLM 呼び出しには時間がかかるので、
    // その間に状況が変わっていないか、書き込み直前にもう一度同じ安全性チェックを行う。
    const saveSummaryToDisk = async (
      markdownSummary: string,
      target: {
        summaryPath: string;
        filePathForDisplay: string;
        isDefaultTarget: boolean;
        realProjectRoot: string;
      },
    ): Promise<{
      filePathForDisplay: string;
      fullPath: string;
    }> => {
      const summaryContent = `${markdownSummary}\n${buildSummaryFooter(
        new Date().toISOString(),
      )}`;

      // Re-check the leaf right before writing to narrow the TOCTOU window
      // between resolveSummaryTarget (pre-LLM) and the write (post-LLM).
      // The default target is the user's own .qwen/ directory — a symlinked
      // .qwen/ is a deliberate setup, not an attack vector.
      //
      // 日本語
      // resolveSummaryTarget（LLM 呼び出し前）と書き込み（LLM 呼び出し後）の間の TOCTOU（検査時と使用時の
      // ずれ）の窓を狭めるため、書き込み直前に末端を再検査する。既定ターゲットはユーザー自身の .qwen/
      // ディレクトリであり、.qwen/ をシンボリックリンクにしているのは意図的な構成で、攻撃経路ではない。
      if (!target.isDefaultTarget) {
        await assertLeafNotSymlinkEscape(
          target.summaryPath,
          target.realProjectRoot,
        );
      }

      const preWriteStat = await fsPromises
        .stat(target.summaryPath)
        .catch(() => null);

      // Re-run the overwrite guard: a file created during generation (the
      // slow step) would otherwise be silently destroyed.
      // 日本語: 上書きガードを再実行する。そうしないと、生成中（時間のかかる工程）に作られたファイルが
      // 黙って破壊されてしまう。
      if (
        !target.isDefaultTarget &&
        preWriteStat?.isFile() &&
        preWriteStat.size > 0
      ) {
        const existing = await readSummaryTail(target.summaryPath).catch(
          () => '',
        );
        if (!isGeneratedSummary(existing)) {
          throw new Error(
            t(
              'Summary path already exists and is not a generated summary: {{path}}',
              { path: target.filePathForDisplay },
            ),
          );
        }
      }

      // 【補足】既定ターゲットの .qwen/ を新規作成する場合は所有者のみアクセス可（0o700）にする。
      // ファイルは新規作成時に 0o600（所有者のみ読み書き）となる。
      await fsPromises.mkdir(path.dirname(target.summaryPath), {
        recursive: true,
        ...(target.isDefaultTarget ? { mode: 0o700 } : {}),
      });
      // writeFile's mode applies at creation; for an existing file the user may
      // have relaxed, the mode argument is ignored and permissions are kept.
      // 日本語: writeFile の mode は作成時にだけ適用される。ユーザーが権限を緩めたかもしれない既存ファイルでは
      // mode 引数は無視され、権限はそのまま保たれる。
      await fsPromises.writeFile(target.summaryPath, summaryContent, {
        encoding: 'utf8',
        mode: 0o600,
      });

      return {
        filePathForDisplay: target.filePathForDisplay,
        fullPath: target.summaryPath,
      };
    };

    // 【補足】以下 3 つは対話モード専用の UI 更新ヘルパー。それ以外のモードでは何もしない。
    // - emitInteractivePending: 「生成中」「保存中」の保留アイテムを表示
    // - completeInteractive: 保留表示を消し、完了アイテム（保存先パス付き）を履歴に追加
    // - failInteractive: 保留表示を消し、エラー行を追加（ESC で中断された場合は何もしない）
    const emitInteractivePending = (stage: 'generating' | 'saving') => {
      if (executionMode !== 'interactive') {
        return;
      }
      const pendingMessage: HistoryItemSummary = {
        type: 'summary',
        summary: {
          isPending: true,
          stage,
        },
      };
      ui.setPendingItem(pendingMessage);
    };

    const completeInteractive = (filePathForDisplay: string) => {
      if (executionMode !== 'interactive') {
        return;
      }
      ui.setPendingItem(null);
      const completedSummaryItem: HistoryItemSummary = {
        type: 'summary',
        summary: {
          isPending: false,
          stage: 'completed',
          filePath: filePathForDisplay,
        },
      };
      ui.addItem(completedSummaryItem, Date.now());
    };

    const formatErrorMessage = (error: unknown): string =>
      t('Failed to generate project context summary: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      });

    const failInteractive = (error: unknown) => {
      if (executionMode !== 'interactive') {
        return;
      }
      // If cancelled via ESC, don't show error — cancelSlashCommand already handled UI
      // ESC で取り消された場合はエラーを表示しない — UI の処理は cancelSlashCommand が済ませている。
      if (abortSignal?.aborted) {
        return;
      }
      ui.setPendingItem(null);
      ui.addItem(
        {
          type: 'error' as const,
          text: `✗ ${formatErrorMessage(error)}`,
        },
        Date.now(),
      );
    };

    const formatSuccessMessage = (filePathForDisplay: string): string =>
      t('Saved project summary to {{filePathForDisplay}}.', {
        filePathForDisplay,
      });

    // 【補足】要約する会話が無い場合の応答。ACP モードではストリーム形式（stream_messages）で返す。
    // `async function*` は非同期ジェネレーター関数で、yield した値を for await で順に取り出せる。
    const returnNoConversationMessage = (): SlashCommandActionReturn => {
      const msg = t('No conversation found to summarize.');
      if (executionMode === 'acp') {
        const messages = async function* () {
          yield {
            messageType: 'info' as const,
            content: msg,
          };
        };
        return {
          type: 'stream_messages',
          messages: messages(),
        };
      }
      return {
        type: 'message',
        messageType: 'info',
        content: msg,
      };
    };

    // 【補足】要約処理の本体: 保存先解決 → 生成 → （中断確認）→ 保存 → 完了表示 の順に実行する。
    // 中断されていたら DOMException('AbortError') を投げ、保存は行わない。
    const executeSummaryGeneration = async (
      history: ReturnType<typeof getChatHistory>,
    ): Promise<{
      markdownSummary: string;
      filePathForDisplay: string;
    }> => {
      const target = await resolveSummaryTarget();
      emitInteractivePending('generating');
      const markdownSummary = await generateSummaryMarkdown(history);
      if (abortSignal?.aborted) {
        throw new DOMException('Summary generation cancelled.', 'AbortError');
      }
      emitInteractivePending('saving');
      const { filePathForDisplay } = await saveSummaryToDisk(
        markdownSummary,
        target,
      );
      completeInteractive(filePathForDisplay);
      return { markdownSummary, filePathForDisplay };
    };

    // Validate chat history once at the beginning
    // 最初に一度だけ会話履歴を検証する。
    const history = getChatHistory();
    try {
      validateChatHistory(history);
    } catch (_error) {
      return returnNoConversationMessage();
    }

    // 【補足】ACP モード: 「生成中…」→「保存しました」（またはエラー）を順に yield するストリームとして返す。
    // ジェネレーターは呼び出し側が反復を始めた時点で実行されるので、要約処理もそのときに走る。
    if (executionMode === 'acp') {
      const messages = async function* () {
        try {
          yield {
            messageType: 'info' as const,
            content: t('Generating project summary...'),
          };

          const { filePathForDisplay } =
            await executeSummaryGeneration(history);

          yield {
            messageType: 'info' as const,
            content: formatSuccessMessage(filePathForDisplay),
          };
        } catch (error) {
          failInteractive(error);
          yield {
            messageType: 'error' as const,
            content: formatErrorMessage(error),
          };
        }
      };

      return {
        type: 'stream_messages',
        messages: messages(),
      };
    }

    try {
      const { filePathForDisplay } = await executeSummaryGeneration(history);

      if (executionMode === 'non_interactive') {
        return {
          type: 'message',
          messageType: 'info',
          content: formatSuccessMessage(filePathForDisplay),
        };
      }

      // Interactive mode: UI components already display progress and completion.
      // 対話モード: 進捗と完了は UI コンポーネントが既に表示しているので、空の内容を返す。
      return {
        type: 'message',
        messageType: 'info',
        content: '',
      };
    } catch (error) {
      failInteractive(error);

      return {
        type: 'message',
        messageType: 'error',
        content:
          executionMode === 'interactive' ? '' : formatErrorMessage(error),
      };
    }
  },
};
