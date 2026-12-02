/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄・コマンド処理まわりの汎用ユーティリティ集。
// - 入力文字列の分類: isAtCommand（@ ファイル参照）、isSlashCommand（/ コマンド）、isBtwCommand（/btw 脇質問）
// - スラッシュコマンドの補完・ハイライト: findMidInputSlashCommand, getBestSlashCommandMatch,
//   findSlashCommandTokens（packages/cli/src/ui/hooks/useCommandCompletion.tsx, ui/utils/highlight.ts から利用）
// - コンテキストファイル告知（"Read context files:"）の一回限りラッチ判定（ui/AppContainer.tsx から利用）
// - OS ごとのクリップボードコピー（copyToClipboard）と URL を開くコマンド（getUrlOpenCommand）
// 主な呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts, ui/hooks/use-llm-stream.ts,
// ui/components/InputPrompt.tsx, OpenTUI 版の ui/opentui/* など。

import type { SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  isStackedSkillCompletableCommand,
  isValidStackedSkillPrefix,
  parseSlashCommand,
} from '../commands/commands.js';
import type { SlashCommand } from '../commands/types.js';
import type { RecentSlashCommands } from '../hooks/useSlashCompletion.js';
import { MessageType } from '../types.js';
import { isWaylandSession, writeOsc52 } from './clipboardUtils.js';
import { toCodePoints } from './textUtils.js';

/** Shared prefix for the context-files announcement INFO item.
 * Used by both the emission site and the rewind re-arm matcher so the
 * pairing is enforced by construction, not by exact-spelling coupling. */
// コンテキストファイル告知の INFO アイテムに付ける共通の接頭辞。告知を出す側と、rewind（巻き戻し）時に
// ラッチを再武装する照合側の両方で使い、両者の対応を綴りの一致に頼らず構造的に保証する。
// 【補足】コンテキストファイル = QWEN.md などモデルに自動で読み込ませるファイル。
export const CONTEXT_FILES_ANNOUNCEMENT_PREFIX = 'Read context files:';

/** Whether a history item is the context-files announcement. （履歴アイテムがコンテキストファイル告知かどうか） */
// 【補足】ui/AppContainer.tsx で履歴を復元（/restore, /resume）した際、復元後の履歴に告知が
// 既に含まれているかを判定し、告知の重複を防ぐのに使われる。
export function isContextFilesAnnouncement(item: {
  type: string;
  text?: string;
}): boolean {
  return (
    item.type === MessageType.INFO &&
    typeof item.text === 'string' &&
    item.text.startsWith(CONTEXT_FILES_ANNOUNCEMENT_PREFIX)
  );
}

/**
 * Common Windows console code pages (CP) used for encoding conversions.
 *
 * @remarks
 * - `UTF8` (65001): Unicode (UTF-8) — recommended for cross-language scripts.
 * - `GBK` (936): Simplified Chinese — default on most Chinese Windows systems.
 * - `BIG5` (950): Traditional Chinese.
 * - `LATIN1` (1252): Western European — default on many Western systems.
 *
 * 日本語
 * エンコーディング変換に使う、Windows コンソールの代表的なコードページ（CP）。
 * - `UTF8`（65001）: Unicode（UTF-8）。多言語を扱うスクリプトに推奨。
 * - `GBK`（936）: 簡体字中国語。多くの中国語版 Windows の既定。
 * - `BIG5`（950）: 繁体字中国語。
 * - `LATIN1`（1252）: 西欧言語。多くの欧米版 Windows の既定。
 * （日本語版 Windows の既定は CP932 だが、ここには含まれていない）
 * 【補足】`as const` を付けると各値がリテラル型（65001 など）として固定され、読み取り専用になる。
 * 直後の `type CodePage` はその値の型のユニオン（65001 | 936 | 950 | 1252）を作る定型句で、
 * Java の enum に近い使い方を「値（オブジェクト）」と「型」を同名で定義して実現している。
 */
export const CodePage = {
  UTF8: 65001,
  GBK: 936,
  BIG5: 950,
  LATIN1: 1252,
} as const;

export type CodePage = (typeof CodePage)[keyof typeof CodePage];
/**
 * Checks if a query string potentially represents an '@' command.
 * It triggers if the query starts with '@' or contains '@' preceded by whitespace
 * and followed by a non-whitespace character.
 *
 * @param query The input query string.
 * @returns True if the query looks like an '@' command, false otherwise.
 *
 * 日本語
 * クエリ文字列が '@' コマンド（`@path/to/file` のようなファイル参照）らしいかを判定する。
 * '@' で始まるか、空白の直後に '@' があり、その後に空白以外の文字が続く場合に真となる。
 * 【注意: 実装との差異】実装の正規表現 /\s@/ は「@ の後に空白以外の文字が続く」ことまでは
 * 確認していない（"foo @" も真になる）。
 * @param query The input query string. （入力されたクエリ文字列）
 * @returns True if the query looks like an '@' command, false otherwise. （'@' コマンドらしければ true）
 */
export const isAtCommand = (query: string): boolean =>
  // Check if starts with @ OR has a space, then @
  // @ で始まる、または空白の直後に @ があるかを調べる
  query.startsWith('@') || /\s@/.test(query);

// 【補足】パス区切り文字（/ または \）にマッチする。"/usr/bin" のようなパス入力を
// スラッシュコマンドと誤認しないために使う。
const SLASH_PATH_SEPARATOR_RE = /[/\\]/;

// 【補足】チャット記録（セッション再開用の JSONL 記録）に保存しないスラッシュコマンド名の集合。
// 終了・クリア・セッション切り替えなど、再開時に再生しても意味がない/有害なコマンドが入る。
// packages/cli/src/ui/hooks/slashCommandProcessor.ts で記録可否の判定に使われる。
// ReadonlySet は TypeScript の読み取り専用ビュー型（add/delete を型レベルで禁止）。
export const SLASH_COMMANDS_SKIP_RECORDING: ReadonlySet<string> = new Set([
  'quit',
  'exit',
  'clear',
  'reset',
  'new',
  'resume',
  'delete',
  'branch',
  'btw',
  'history',
]);

// 【補足】先頭の "/" を除き、最初の空白までの語（コマンド名部分）を返す。例: "/stats model" → "stats"
export const getSlashCommandFirstToken = (query: string): string =>
  query.slice(1).trimStart().split(/\s+/u)[0] ?? '';

// 【補足】入力内容を記録すべきでない「非公開」の組み込みコマンドかを判定する。
// /advisor と /memory migrate-worktree が該当し、slashCommandProcessor.ts のチャット記録や
// acp-integration/session/Session.ts で記録対象から外すのに使われる。
export function isPrivateBuiltinSlashCommand(
  query: string,
  command: string,
): boolean {
  return (
    command === 'advisor' ||
    (command === 'memory' &&
      /^[/?]\s*memory\s+migrate-worktree(?:\s|$)/u.test(query.trimStart()))
  );
}

// 【補足】コマンド名部分にパス区切りが含まれるか（"/tmp/foo" のような入力の判定用）。
export const hasSlashCommandPathSeparator = (query: string): boolean =>
  SLASH_PATH_SEPARATOR_RE.test(getSlashCommandFirstToken(query));

/**
 * Checks if a query string potentially represents an '/' command.
 * It triggers if the query starts with '/' but excludes code comments like '//'
 * and '/*', and file paths where the first token contains a path separator.
 *
 * WARNING: This lexical classifier is also used as the legacy fallback for
 * UI history items that do not have explicit sentToModel metadata. Coordinate
 * changes here with isRealUserTurn in historyMapping.ts.
 *
 * 日本語
 * クエリ文字列が '/' コマンドらしいかを判定する。'/' で始まる場合に真となるが、'//' や '/*' のような
 * コードのコメントと、最初のトークンにパス区切りを含むファイルパスは除外する。
 *
 * 警告: この字句ベースの分類器は、明示的な sentToModel メタデータを持たない UI 履歴アイテムに対する
 * レガシーのフォールバックとしても使われている。ここを変更する場合は historyMapping.ts の
 * isRealUserTurn と足並みをそろえること。
 *
 * @param query The input query string. （入力されたクエリ文字列）
 * @returns True if the query looks like an '/' command, false otherwise. （'/' コマンドらしければ true）
 */
export const isSlashCommand = (query: string): boolean => {
  if (!query.startsWith('/')) {
    return false;
  }

  // Exclude line comments that start with '//'
  // '//' で始まる行コメントは除外する
  if (query.startsWith('//')) {
    return false;
  }

  // Exclude block comments that start with '/*'
  // '/*' で始まるブロックコメントは除外する
  if (query.startsWith('/*')) {
    return false;
  }

  if (hasSlashCommandPathSeparator(query)) {
    return false;
  }

  return true;
};

// 【補足】"/btw" または "?btw" の直後が空白か文字列末尾であるものにマッチ（"/btwx" は不一致）。
const BTW_COMMAND_RE = /^[/?]btw(?:\s|$)/;

/**
 * Checks if a query is a /btw side-question invocation.
 * Accepts both "/btw" and "?btw" prefixes.
 *
 * 日本語
 * クエリが /btw（脇道の質問 = 本筋の会話を進めずに尋ねる機能）の呼び出しかを判定する。
 * "/btw" と "?btw" の両方の接頭辞を受け付ける。
 */
export const isBtwCommand = (query: string): boolean => {
  const trimmed = query.trim();
  return trimmed.length > 0 && BTW_COMMAND_RE.test(trimmed);
};

/**
 * Whether a submission consumes the one-shot context-file announcement.
 * Heuristically mirrors the downstream input classification so the latch
 * is consumed by the submission most likely to start the first main model
 * turn: blank input is dropped by the queue, /btw side-questions are
 * deliberately exempt (they fork via runForkedAgent without advancing the
 * main conversation — note ?btw is NOT exempt: it is not a slash command
 * and goes to the main model as a plain query), shell-mode input is
 * intercepted, and
 * local slash commands resolve without a model turn — but model-invocable
 * slash commands (skills) are expanded into a submit_prompt and routed
 * before the shell-mode intercept, so they consume it even
 * while shell mode is active. This is a prediction, not an admission
 * guarantee; rare post-admission aborts and built-in submit_prompt
 * commands without the modelInvocable flag are out of scope here.
 *
 * 日本語
 * その送信が、一回限りのコンテキストファイル告知（ラッチ）を消費するかどうか。
 * 下流の入力分類をヒューリスティックに模倣し、最初のメインモデルのターンを開始する可能性が最も高い
 * 送信でラッチが消費されるようにする:
 * - 空入力はキューで捨てられる
 * - /btw の脇質問は意図的に除外（runForkedAgent で分岐し、メインの会話を進めない。
 *   ただし ?btw は除外されない点に注意: スラッシュコマンドではなく、通常のクエリとして
 *   メインモデルに送られる）
 * - シェルモードの入力は横取りされる
 * - ローカルのスラッシュコマンドはモデルのターン無しで完結する
 * ただし、モデルから呼び出し可能なスラッシュコマンド（スキル）は submit_prompt に展開され、
 * シェルモードの横取りより前にルーティングされるので、シェルモード中でもラッチを消費する。
 * これは予測であって、受理（admission）を保証するものではない。受理後のまれな中断や、
 * modelInvocable フラグを持たない組み込みの submit_prompt コマンドはここでは扱わない。
 * 【補足】呼び出し元は packages/cli/src/ui/AppContainer.tsx の送信処理（および OpenTUI 版の
 * ui/opentui/opentui-app-shell.tsx）。true のときに「Read context files: …」の告知が一度だけ表示される。
 */
export function consumesContextAnnouncementLatch(
  trimmedPrompt: string,
  options: {
    shellModeActive: boolean;
    slashCommands: readonly SlashCommand[];
  },
): boolean {
  if (trimmedPrompt.length === 0) {
    return false;
  }
  // Only /btw forks (runForkedAgent, no main turn); ?btw is not a slash
  // command and reaches the main model as a plain query, so it must
  // consume the latch like any other prompt.
  // 分岐するのは /btw だけ（runForkedAgent、メインのターン無し）。?btw はスラッシュコマンドではなく
  // 通常のクエリとしてメインモデルに届くので、他のプロンプトと同様にラッチを消費しなければならない。
  if (/^\/btw(?:\s|$)/.test(trimmedPrompt)) {
    return false;
  }
  if (isSlashCommand(trimmedPrompt)) {
    // Slash commands are routed before the shell-mode intercept, so shell
    // mode does not exclude them; only the model-invocable ones (expanded
    // into a submit_prompt) reach the model — user-invoked skills with
    // disableModelInvocation and description-less extension commands also
    // expand to submit_prompt but are deliberately exempt.
    //
    // 日本語
    // スラッシュコマンドはシェルモードの横取りより前にルーティングされるため、シェルモードでも除外
    // されない。モデルに届くのはモデル呼び出し可能なもの（submit_prompt に展開されるもの）だけ。
    // disableModelInvocation 付きのユーザー呼び出しスキルや、説明（description）を持たない拡張機能
    // コマンドも submit_prompt に展開されるが、意図的に除外している。
    // 【補足】`?.modelInvocable === true` は、commandToExecute が undefined なら undefined === true
    // で false になる（オプショナルチェーン）。
    return (
      parseSlashCommand(trimmedPrompt, options.slashCommands).commandToExecute
        ?.modelInvocable === true
    );
  }
  if (options.shellModeActive) {
    return false;
  }
  return true;
}

const debugLogger = createDebugLogger('COMMAND_UTILS');

// 【補足】外部コマンドの失敗をメッセージ文字列にする。ENOENT（実行ファイルが見つからない）なら
// "<command> not found"、それ以外の Error ならそのメッセージ、Error 以外なら String() 変換。
const formatCommandFailure = (error: unknown, command: string): string =>
  error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'
    ? `${command} not found`
    : error instanceof Error
      ? error.message
      : String(error);

// Copies a string snippet to the clipboard for different platforms
// 文字列をプラットフォームごとの方法でクリップボードへコピーする
// 【補足】外部コマンドに標準入力でテキストを流し込む方式。
// - Windows: `cmd /c "chcp 65001 >nul && clip"`（コードページを UTF-8 にしてから clip）
// - macOS: pbcopy
// - Linux: Wayland なら wl-copy → xclip → xsel → OSC 52（端末エスケープシーケンス）の順にフォールバック
// 失敗時は理由をまとめた Error を投げる（呼び出し側でユーザーへ表示）。
export const copyToClipboard = async (text: string): Promise<void> => {
  let wlCopyError: unknown;

  // 【補足】コマンドを spawn し、stdin に text を書き込んで閉じ、終了コード 0 なら resolve、
  // それ以外は stderr の内容付きで reject する Promise を返すヘルパー。
  // spawn はイベント駆動（'error' / 'close'）なので、new Promise で包んで await できるようにしている。
  const run = (cmd: string, args: string[], options?: SpawnOptions) =>
    new Promise<void>((resolve, reject) => {
      const child = options ? spawn(cmd, args, options) : spawn(cmd, args);
      let stderr = '';
      if (child.stderr) {
        child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
      }
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) return resolve();
        const errorMsg = stderr.trim();
        reject(
          new Error(
            `'${cmd}' exited with code ${code}${errorMsg ? `: ${errorMsg}` : ''}`,
          ),
        );
      });
      if (child.stdin) {
        child.stdin.on('error', reject);
        child.stdin.write(text);
        child.stdin.end();
      } else {
        reject(new Error('Child process has no stdin stream to write to.'));
      }
    });

  // Configure stdio for Linux clipboard commands.
  // - stdin: 'pipe' to write the text that needs to be copied.
  // - stdout: 'inherit' since we don't need to capture the command's output on success.
  // - stderr: 'pipe' to capture error messages (e.g., "command not found") for better error handling.
  //
  // 日本語
  // Linux のクリップボードコマンド用に stdio を設定する。
  // - stdin: コピーしたいテキストを書き込むため 'pipe'。
  // - stdout: 成功時にコマンドの出力を取得する必要はないので 'inherit'。
  // - stderr: エラーメッセージ（例: "command not found"）を取得してエラー処理を改善するため 'pipe'。
  const linuxOptions: SpawnOptions = { stdio: ['pipe', 'inherit', 'pipe'] };

  switch (process.platform) {
    case 'win32':
      return run('cmd', ['/c', `chcp ${CodePage.UTF8} >nul && clip`]);
    case 'darwin':
      return run('pbcopy', []);
    case 'linux':
      if (isWaylandSession()) {
        try {
          // Prefer the native Wayland clipboard. X11 tools may be installed
          // under XWayland but still be unable to access the active clipboard.
          // Ignore stderr because wl-copy's clipboard-owning daemon inherits it;
          // a pipe would prevent Node's close event from firing.
          //
          // 日本語
          // ネイティブの Wayland クリップボードを優先する。X11 のツールは XWayland 下でインストール
          // されていても、アクティブなクリップボードにアクセスできない場合がある。
          // stderr は無視する。wl-copy がクリップボード保持のために残すデーモンが stderr を継承する
          // ため、pipe にすると Node の close イベントが発火しなくなってしまう。
          await run('wl-copy', ['-t', 'text/plain'], {
            stdio: ['pipe', 'inherit', 'ignore'],
          });
          return;
        } catch (error) {
          wlCopyError = error;
          debugLogger.debug(
            'wl-copy failed; falling back to other clipboard methods:',
            error,
          );
          // Fall through to the existing X11 and OSC 52 fallbacks.
          // 既存の X11 と OSC 52 のフォールバックへ処理を続ける。
        }
      }
      try {
        await run('xclip', ['-selection', 'clipboard'], linuxOptions);
      } catch (primaryError) {
        try {
          // If xclip fails for any reason, try xsel as a fallback.
          // xclip が何らかの理由で失敗したら、フォールバックとして xsel を試す。
          await run('xsel', ['--clipboard', '--input'], linuxOptions);
        } catch (fallbackError) {
          const xclipNotFound =
            primaryError instanceof Error &&
            (primaryError as NodeJS.ErrnoException).code === 'ENOENT';
          const xselNotFound =
            fallbackError instanceof Error &&
            (fallbackError as NodeJS.ErrnoException).code === 'ENOENT';
          const wlCopyFailure =
            wlCopyError === undefined
              ? ''
              : `wl-copy failed ("${formatCommandFailure(wlCopyError, 'wl-copy')}"); `;
          if (xclipNotFound && xselNotFound) {
            // Neither xclip nor xsel available — try OSC 52 escape sequence
            // (works over SSH without X11 display server).
            // xclip も xsel も無い場合は OSC 52 エスケープシーケンスを試す
            // （X11 ディスプレイサーバーが無くても SSH 越しに動作する）。
            // 【補足】OSC 52 は端末エミュレーターにクリップボード書き込みを依頼する制御シーケンス。
            // TTY でない（パイプ出力など）と使えないため、writeOsc52() が false を返したらエラー。
            if (!writeOsc52(text)) {
              throw new Error(
                `Clipboard unavailable: ${wlCopyFailure}xclip/xsel not found and OSC 52 requires a TTY. Try running inside a terminal emulator.`,
              );
            }
            return;
          }

          const primaryMsg = formatCommandFailure(primaryError, 'xclip');
          const fallbackMsg = formatCommandFailure(fallbackError, 'xsel');

          // Tools exist but failed — try OSC 52 before giving up
          // ツールはあるが失敗した場合も、諦める前に OSC 52 を試す
          if (writeOsc52(text)) return;

          throw new Error(
            `Clipboard unavailable: ${wlCopyFailure}xclip/xsel failed ("${primaryMsg}", "${fallbackMsg}") and OSC 52 requires a TTY. Try running inside a terminal emulator.`,
          );
        }
      }
      return;
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
};

// 【補足】URL をブラウザで開く OS コマンド名を返す。packages/cli/src/ui/commands/setupGithubCommand.ts から使われる。
export const getUrlOpenCommand = (): string => {
  // --- Determine the OS-specific command to open URLs ---
  //
  // 日本語
  // OS ごとに URL を開くコマンドを決める。
  let openCmd: string;
  switch (process.platform) {
    case 'darwin':
      openCmd = 'open';
      break;
    case 'win32':
      openCmd = 'start';
      break;
    case 'linux':
      openCmd = 'xdg-open';
      break;
    default:
      // Default to xdg-open, which appears to be supported for the less popular operating systems.
      //
      // 日本語
      // 利用例の少ない OS でも使えるとみられる xdg-open を既定にする。
      openCmd = 'xdg-open';
      debugLogger.warn(
        `Unknown platform: ${process.platform}. Attempting to open URLs with: ${openCmd}.`,
      );
      break;
  }
  return openCmd;
};

/**
 * Represents a slash command token found mid-input (not at position 0).
 * e.g., in "hello /st", startPos=6, partialCommand="st"
 *
 * 日本語
 * 入力の途中（位置 0 以外）で見つかったスラッシュコマンドのトークンを表す。
 * 例: "hello /st" なら startPos=6、partialCommand="st"
 */
export type MidInputSlashCommand = {
  /** Full token including slash, e.g. "/st" （スラッシュを含むトークン全体） */
  token: string;
  /** Position of the "/" in the full input string （入力文字列全体における "/" の位置） */
  startPos: number;
  /** Command portion without slash, e.g. "st" （スラッシュを除いたコマンド部分） */
  partialCommand: string;
};

/**
 * A slash command is completable mid-input (not at the start of the line) only
 * when it is model-invocable and not hidden: built-in commands typed in the
 * middle of text won't be executed, and hidden commands shouldn't surface.
 * Shared so the dropdown filter, ghost-text fallback, and exact-match suppressor
 * all agree on which commands qualify.
 *
 * 日本語
 * スラッシュコマンドを入力の途中（行頭以外）で補完できるのは、モデルから呼び出し可能で、かつ
 * 非表示でない場合だけ。文中に打たれた組み込みコマンドは実行されないし、非表示のコマンドは
 * 表に出すべきでない。ドロップダウンの絞り込み、ゴーストテキスト（薄く表示される補完候補）の
 * フォールバック、完全一致時の抑制のすべてが同じ判定を使うよう共通化している。
 */
export function isMidInputCompletableCommand(cmd: SlashCommand): boolean {
  return cmd.modelInvocable === true && !cmd.hidden;
}

/**
 * Finds a slash command token that appears mid-input (not at position 0).
 * Only triggers when the "/" is preceded by whitespace and the cursor is
 * right at or within the partial command (no text between cursor and slash).
 *
 * A buffer may start with a slash command and still contain a later mid-input
 * slash token (for example, "/review /skill" or "/review\n/skill"). The
 * whitespace-before-slash anchor below excludes only the slash at position 0.
 *
 * `cursorOffset` and all returned positions are code-point offsets, so non-BMP
 * characters before the token (e.g. "please 👍 /sto") don't skew the result.
 *
 * 日本語
 * 入力の途中（位置 0 以外）に現れるスラッシュコマンドのトークンを探す。"/" の直前が空白で、
 * カーソルがちょうど部分コマンドの位置にある（カーソルとスラッシュの間に他のテキストが無い）
 * 場合にだけ反応する。
 *
 * バッファがスラッシュコマンドで始まりつつ、後ろに入力途中のスラッシュトークンを含むこともある
 * （例: "/review /skill" や "/review\n/skill"）。下の「スラッシュの前に空白」という条件が
 * 除外するのは位置 0 のスラッシュだけである。
 *
 * `cursorOffset` と戻り値の位置はすべてコードポイント単位のオフセットなので、トークンより前に
 * BMP 外の文字（例: "please 👍 /sto" の絵文字）があっても結果がずれない。
 * 【補足】戻り値が null 以外のとき、入力欄にゴーストテキストやドロップダウン補完が表示される
 * （ui/hooks/useCommandCompletion.tsx、OpenTUI 版は ui/opentui/input-prompt-model.ts）。
 */
export function findMidInputSlashCommand(
  input: string,
  cursorOffset: number,
): MidInputSlashCommand | null {
  // Work in code points. The slash and command chars are always BMP, so once we
  // anchor on the slash, lengths map 1:1 to UTF-16 — only the prefix can drift.
  // コードポイント単位で処理する。スラッシュとコマンド文字は常に BMP 内なので、スラッシュを
  // 基準にすれば長さは UTF-16 と 1 対 1 に対応する。ずれ得るのはその前の部分だけ。
  const codePoints = toCodePoints(input);
  const beforeCursor = codePoints.slice(0, cursorOffset).join('');

  // Match: whitespace then "/" then optional command chars, anchored at end
  // Capture whitespace instead of lookbehind to avoid JSC JIT regression
  // 照合: 空白、"/"、任意のコマンド文字の並びが末尾にあること。
  // JSC（JavaScriptCore。Bun などのエンジン）の JIT の不具合を避けるため、後読み（lookbehind）ではなく
  // 空白自体をマッチに含めている。
  const match = beforeCursor.match(/\s\/([a-zA-Z0-9_:-]*)$/);
  if (!match) return null;

  // Command chars before the cursor; slash sits one code point ahead of them.
  // カーソルより前のコマンド文字。スラッシュはその 1 コードポイント手前にある。
  const partialCommand = match[1];
  const slashPos = cursorOffset - 1 - partialCommand.length;

  // Extend to next space (or end of input) to find the full command name
  // 次の空白（または入力の末尾）まで伸ばして、コマンド名全体を得る
  const textAfterSlash = codePoints.slice(slashPos + 1).join('');
  const commandMatch = textAfterSlash.match(/^[a-zA-Z0-9_:-]*/);
  const fullCommand = commandMatch ? commandMatch[0] : '';

  // Only show ghost text when cursor is exactly at the end of the token.
  // If the cursor is inside the token or past it, return null.
  // ゴーストテキストはカーソルがトークンのちょうど末尾にあるときだけ表示する。
  // カーソルがトークンの内側または後ろにあれば null を返す。
  if (cursorOffset !== slashPos + 1 + fullCommand.length) return null;

  return {
    token: '/' + fullCommand,
    startPos: slashPos,
    partialCommand,
  };
}

/**
 * Finds the best (alphabetically first) prefix-matching command for a partial
 * command string. Returns the completion suffix and full command name, or null.
 *
 * e.g. partialCommand="st" → { suffix: "ats", fullCommand: "stats" }
 *
 * 日本語
 * 部分的なコマンド文字列に前方一致する最良（アルファベット順で最初）のコマンドを探す。
 * 補完の残り部分（suffix）とコマンド名全体を返し、無ければ null。
 * 例: partialCommand="st" → { suffix: "ats", fullCommand: "stats" }
 * 【注意: 実装との差異】実際の並び順は「completionPriority の降順 → 最近使った順
 * （recentCommands の usedAt 降順）→ 名前のアルファベット順」で、アルファベット順は最後の決め手。
 * 【補足】名前が完全一致するコマンドは、argumentHint（引数のヒント）がある場合だけ候補に残す
 * （補完する文字が無いのにゴーストテキストを出さないため）。`a || b || c` で比較結果が 0 のとき
 * だけ次の基準に進む、複数キーソートの定型句。
 */
export function getBestSlashCommandMatch(
  partialCommand: string,
  commands: readonly SlashCommand[],
  recentCommands?: RecentSlashCommands,
): {
  suffix: string;
  fullCommand: string;
  command: SlashCommand;
  argumentHint?: string;
} | null {
  if (!partialCommand) return null;
  const query = partialCommand.toLowerCase();

  const matches = commands
    .filter((cmd) => {
      if (!isMidInputCompletableCommand(cmd)) return false;
      const name = cmd.name.toLowerCase();
      return name.startsWith(query) && (name !== query || !!cmd.argumentHint);
    })
    .sort((left, right) => {
      const leftRecent = recentCommands?.get(left.name);
      const rightRecent = recentCommands?.get(right.name);
      const recentOrder =
        (rightRecent?.usedAt ?? 0) - (leftRecent?.usedAt ?? 0);
      return (
        (right.completionPriority ?? 0) - (left.completionPriority ?? 0) ||
        recentOrder ||
        left.name.localeCompare(right.name)
      );
    });

  const best = matches[0];
  if (!best) return null;
  return {
    suffix: best.name.slice(partialCommand.length),
    fullCommand: best.name,
    command: best,
    argumentHint: best.argumentHint,
  };
}

/**
 * Represents a slash command token found in input text (potentially mid-input).
 *
 * 日本語
 * 入力テキスト中で見つかったスラッシュコマンドのトークン（入力途中のものも含む）を表す。
 * 【補足】ui/utils/highlight.ts が入力欄のシンタックスハイライト（有効なコマンドの色付け）に使う。
 */
export type SlashCommandToken = {
  /** Start index (character position) of the token in the text （テキスト中でのトークンの開始インデックス） */
  start: number;
  /** End index (exclusive) of the token in the text （テキスト中でのトークンの終了インデックス。この位置は含まない） */
  end: number;
  /** The matched command name (without the leading slash) （一致したコマンド名。先頭のスラッシュは含まない） */
  commandName: string;
  /**
   * Whether the token corresponds to a known command.
   * Line-start tokens are valid for all interactive commands. Mid-input tokens
   * are valid when they match a model-invocable command, or when they are
   * stackable skills following an existing stacked-skill prefix.
   *
   * 日本語
   * トークンが既知のコマンドに対応するかどうか。行頭のトークンは対話的に使えるすべてのコマンドで
   * 有効。入力途中のトークンは、モデル呼び出し可能なコマンドに一致する場合か、既存の
   * スタックスキル（複数スキルを連ねて呼ぶ記法）の接頭辞に続くスタック可能なスキルである場合に有効。
   */
  valid: boolean;
};

// 【補足】文字列先頭または空白の直後にある "/英字…" を全件（g フラグ）探す。キャプチャ 1 がコマンド名。
// g フラグ付き正規表現は lastIndex という状態を持つため、使う前に 0 へリセットしている（下の関数内）。
const SLASH_TOKEN_RE = /(?:^|(?<=\s))\/([a-zA-Z][a-zA-Z0-9:_-]*)/g;

/**
 * Finds slash command tokens in input text and marks them as valid/invalid
 * based on the provided command list.
 *
 * - Tokens at position 0 are valid if they match any command.
 * - Mid-input tokens (preceded by whitespace) are valid only if they match a
 *   `modelInvocable` command, since built-in commands typed mid-text won't be
 *   executed, or if they continue a valid stacked-skill prefix.
 *
 * 日本語
 * 入力テキスト中のスラッシュコマンドのトークンを探し、与えられたコマンド一覧に基づいて
 * 有効/無効の印を付ける。
 * - 位置 0 のトークンは、いずれかのコマンドに一致すれば有効。
 * - 入力途中（空白の後）のトークンは、`modelInvocable` のコマンドに一致する場合（文中に打たれた
 *   組み込みコマンドは実行されないため）か、有効なスタックスキルの接頭辞に続く場合だけ有効。
 * 【注意: 実装との差異】実装では位置 0 だけでなく改行直後のトークンも「行頭」として扱い、
 * その場合は userInvocable !== false かつ非表示でないことも有効条件になる。
 * 【補足】コマンド名と別名（altNames）を小文字化したキーで Map に登録し、大文字小文字を
 * 区別せずに照合する。
 */
export function findSlashCommandTokens(
  text: string,
  commands: readonly SlashCommand[],
): SlashCommandToken[] {
  if (!text) return [];

  const commandMapEntries: Array<[string, SlashCommand]> = [];
  for (const cmd of commands) {
    commandMapEntries.push([cmd.name.toLowerCase(), cmd]);
    for (const altName of cmd.altNames ?? []) {
      commandMapEntries.push([altName.toLowerCase(), cmd]);
    }
  }
  const commandMap = new Map<string, SlashCommand>(commandMapEntries);

  const tokens: SlashCommandToken[] = [];
  let match: RegExpExecArray | null;
  SLASH_TOKEN_RE.lastIndex = 0;

  while ((match = SLASH_TOKEN_RE.exec(text)) !== null) {
    const fullMatch = match[0];
    const commandName = match[1];
    const start = match.index;
    const end = start + fullMatch.length;

    // Determine if this is a line-start token (position 0 or preceded by newline)
    // 行頭のトークン（位置 0、または直前が改行）かどうかを判定する
    const precedingChar = start > 0 ? text[start - 1] : null;
    const isLineStart = start === 0 || precedingChar === '\n';

    const cmd = commandMap.get(commandName.toLowerCase());
    let valid = false;
    if (cmd) {
      if (isLineStart) {
        // Line-start: valid if command is user-invocable (interactive)
        // 行頭: コマンドがユーザーから呼び出し可能（対話的）なら有効
        valid = cmd.userInvocable !== false && !cmd.hidden;
      } else {
        // Mid-input: valid if model-invocable, or if this token continues a
        // valid stacked skill invocation.
        // 入力途中: モデル呼び出し可能な場合、またはこのトークンが有効なスタックスキル呼び出しの
        // 続きである場合に有効。
        const prefix = text.slice(0, start);
        valid =
          cmd.modelInvocable === true ||
          (isStackedSkillCompletableCommand(cmd) &&
            isValidStackedSkillPrefix(prefix, commands));
      }
    }

    tokens.push({ start, end, commandName, valid });
  }

  return tokens;
}
