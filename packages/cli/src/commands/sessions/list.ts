/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule, Argv } from 'yargs';
import type {
  SessionService,
  SessionListItem,
  ListSessionsResult,
} from '@qwen-code/qwen-code-core';
import stringWidth from 'string-width';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import { escapeAnsiCtrlCodes } from '../../ui/utils/textUtils.js';
import { initSessionService } from './common.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: `qwen sessions list` の実装。カレントディレクトリのプロジェクトに
// 保存された過去のセッション（会話記録）を、記録ファイルの更新日時が新しい順に一覧表示する。
// packages/cli/src/commands/sessions.ts で `qwen sessions` のサブコマンドとして登録される。
// データ取得は ./common.ts の initSessionService() が作る SessionService
// （packages/core/src/services/sessionService.ts）の listSessions() に任せ、
// ここでは表形式または JSON Lines への整形と、端末出力の無害化を担当する。

/** Fixed column widths for the human-readable table (exported for tests). */
// 利用者向けの表の固定列幅。
// テストで使えるようにエクスポートする。
export const SESSION_COL = 38;
export const TIME_COL = 16;
export const TITLE_COL = 24;
export const BRANCH_COL = 12;

/**
 * Format an ISO 8601 timestamp to a UTC short form: YYYY-MM-DD HH:MM.
 * Uses UTC methods so the human output matches the raw data in JSON.
 */
// ISO 8601 の時刻を UTC の短い YYYY-MM-DD HH:MM 形式にする。
// JSON の元データと表示の時刻を一致させるため、UTC 用のメソッドを使う。
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * Sanitize a user-controllable string for terminal output:
 * 1. Strip \r, \n, and \t to prevent carriage-return / log-injection
 *    attacks and to keep table columns aligned.
 * 2. Escape ANSI escape sequences that could manipulate the terminal.
 * 3. Strip remaining C0 control characters (0x00-0x08, 0x0b, 0x0c,
 *    0x0e-0x1f) and C1 controls (0x7f-0x9f) that can cause disruptive
 *    terminal behaviour (bell, backspace, cursor movement, etc.).
 */
// 利用者が指定できる文字列を端末に安全に表示できる形にする。
// まず復帰、改行、タブを除いて行の偽装や列ずれを防ぎ、次に端末を操作する ANSI エスケープを無効化する。
// 最後に残った C0（0x00–0x08、0x0b、0x0c、0x0e–0x1f）および C1（0x7f–0x9f）制御文字を除き、ベル、後退、カーソル移動などを防ぐ。
function sanitize(value: string): string {
  // 【補足】セッションのタイトルや最初のプロンプトはモデルや利用者が書いた任意の文字列なので、
  // そのまま端末に出すと表示の偽装や端末操作に悪用され得る。厳密には 0x7f は DEL で、
  // C1 制御文字は 0x80–0x9f だが、正規表現ではどちらもまとめて除いている。

  // Strip \r, \n, \t — these either inject fake newlines or misalign columns.
  // 行を偽装したり表の列をずらしたりする復帰、改行、タブを取り除く。
  const stripped = value.replace(/[\r\n\t]/g, '');
  // Neutralize ANSI escape sequences (e.g. colour codes).
  // 色指定などの ANSI エスケープシーケンスを無効化する。
  const escaped = escapeAnsiCtrlCodes(stripped);
  // Remove remaining C0/C1 controls that escapeAnsiCtrlCodes doesn't cover.
  // escapeAnsiCtrlCodes が処理しない残りの C0/C1 制御文字を除く。
  // eslint-disable-next-line no-control-regex
  return escaped.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

/**
 * Pad a string to the given display width using spaces.
 * Uses string-width so CJK characters occupy the correct number of columns.
 */
// 指定した表示幅になるよう空白を補う。
// string-width で CJK 文字が占める列数も正しく数える。
function padDisplay(str: string, width: number): string {
  const currentWidth = stringWidth(str);
  if (currentWidth >= width) return str;
  return str + ' '.repeat(width - currentWidth);
}

/**
 * Truncate a string to at most `maxLen` *display columns*.
 * Appends "..." when truncation occurs and maxLen > 3.
 *
 * Unlike String.prototype.slice this iterates by code point and measures
 * each glyph with string-width, so CJK characters are handled correctly.
 */
// 文字列を表示上の maxLen 列以内に収める。
// 切り詰める際に maxLen が3より大きければ「...」を末尾に付ける。
// String.prototype.slice と異なり、コードポイント単位で走査して string-width で各文字の幅を測るので、CJK 文字も扱える。
function truncate(str: string, maxLen: number): string {
  const width = stringWidth(str);
  if (width <= maxLen) return str;

  const suffix = maxLen > 3 ? '...' : '';
  const target = maxLen - stringWidth(suffix);

  // 【補足】for...of で文字列を回すと UTF-16 のコード単位ではなくコードポイント単位で取り出せる
  // （サロゲートペアの絵文字などを途中で割らない）。幅の合計が target を超えたら打ち切る。
  let result = '';
  let w = 0;
  for (const char of str) {
    w += stringWidth(char);
    if (w > target) break;
    result += char;
  }
  return result + suffix;
}

// 【補足】人間向けの表形式で出力する。PROMPT 列だけは端末幅（process.stdout.columns、
// パイプ時など不明なら 80）から残りを割り当て、最低 20 列を確保する。
// TITLE はユーザーが付けた customTitle を優先し、無ければ最初のプロンプトを使う
// （`!= null` は null と undefined の両方を弾く書き方。空文字列は有効なタイトルとして扱われる）。
function outputHuman(items: SessionListItem[]): void {
  if (items.length === 0) {
    writeStdoutLine('No sessions found.');
    return;
  }

  const termWidth = process.stdout.columns ?? 80;
  // 4 = spaces between the 5 columns (SESSION TIME TITLE BRANCH PROMPT)
  // 5列（SESSION、TIME、TITLE、BRANCH、PROMPT）の間に置く空白が4個。
  const PROMPT_COL = Math.max(
    20,
    termWidth - SESSION_COL - TIME_COL - TITLE_COL - BRANCH_COL - 4,
  );

  const header =
    padDisplay('SESSION ID', SESSION_COL) +
    ' ' +
    padDisplay('STARTED', TIME_COL) +
    ' ' +
    padDisplay('TITLE', TITLE_COL) +
    ' ' +
    padDisplay('BRANCH', BRANCH_COL) +
    ' ' +
    'PROMPT';

  writeStdoutLine(header);

  for (const item of items) {
    const sessionId = truncate(
      sanitize(String(item.sessionId ?? '')),
      SESSION_COL,
    );
    const time = truncate(sanitize(formatTime(item.startTime)), TIME_COL);
    const sanitizedPrompt = sanitize(item.prompt ?? '');
    const title = truncate(
      item.customTitle != null ? sanitize(item.customTitle) : sanitizedPrompt,
      TITLE_COL,
    );
    const branch = truncate(
      item.gitBranch != null ? sanitize(item.gitBranch) : '-',
      BRANCH_COL,
    );
    const prompt = truncate(sanitizedPrompt, PROMPT_COL);

    writeStdoutLine(
      `${padDisplay(sessionId, SESSION_COL)} ${padDisplay(time, TIME_COL)} ${padDisplay(title, TITLE_COL)} ${padDisplay(branch, BRANCH_COL)} ${prompt}`,
    );
  }
}

// 【補足】--json 出力の 1 行分。任意項目は undefined ではなく null にそろえ、
// JSON 上でキーが消えないようにする（JSON.stringify は undefined のキーを省略するため）。
function toJsonItem(item: SessionListItem): Record<string, unknown> {
  return {
    sessionId: item.sessionId,
    startTime: item.startTime,
    mtime: item.mtime,
    prompt: item.prompt,
    gitBranch: item.gitBranch ?? null,
    customTitle: item.customTitle ?? null,
    titleSource: item.titleSource ?? null,
    filePath: item.filePath,
    cwd: item.cwd,
  };
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface ListArgs {
  json?: boolean;
  limit?: number;
}

export async function handleList(argv: ListArgs): Promise<void> {
  let svc: SessionService;
  try {
    svc = initSessionService();
  } catch (err) {
    writeStderrLine(
      `Error: failed to initialize session service: ${formatError(err)}`,
    );
    process.exit(1);
    return;
  }

  // 【補足】最大 limit 件（既定 20）を取得する。Agent Host や Agent 経由で作られた
  // セッション（sourceType で判別）は一覧から除外する。理由は、利用者が直接開いたものでは
  // ないためと考えられる【推測】。
  // hasMore はまだ続きがあるかどうかを表す。
  let result: ListSessionsResult;
  try {
    result = await svc.listSessions({
      size: argv.limit ?? 20,
      excludeSourceTypes: [
        AGENT_HOST_SESSION_SOURCE_TYPE,
        AGENT_SESSION_SOURCE_TYPE,
      ],
    });
  } catch (err) {
    writeStderrLine(`Error: failed to list sessions: ${formatError(err)}`);
    process.exit(1);
    return;
  }

  if (argv.json) {
    for (const item of result.items) {
      writeStdoutLine(JSON.stringify(toJsonItem(item)));
    }
    // Emit hasMore hint via stderr so it never contaminates the stdout JSON
    // stream, keeping pipelines like `qwen sessions list --json | jq …` safe.
    // hasMore のヒントを標準エラーに出し、標準出力の JSON に混入させない。
    // qwen sessions list --json | jq … のようなパイプラインがそのまま使える。
    if (result.items.length > 0 && result.hasMore) {
      writeStderrLine(
        `Note: ${result.items.length} sessions shown, more available. Use --limit to show more.`,
      );
    }
  } else {
    outputHuman(result.items);
    if (result.items.length > 0 && result.hasMore) {
      writeStdoutLine(
        `Showing ${result.items.length} sessions. Use --limit to show more.`,
      );
    }
  }
}

export const listCommand: CommandModule<unknown, ListArgs> = {
  command: 'list',
  describe: 'List sessions',
  builder: (yargs: Argv) =>
    yargs
      .option('json', {
        type: 'boolean',
        describe: 'Output as JSON Lines',
        default: false,
      })
      .option('limit', {
        type: 'number',
        describe: 'Maximum number of sessions to show',
        default: 20,
        // 【補足】coerce は yargs が値を変換する関数。正の整数以外（0、負数、小数、NaN）は
        // エラーにせず既定の 20 に置き換える。
        coerce: (v) => (Number.isInteger(v) && v > 0 ? v : 20),
      }),
  handler: async (argv) => {
    await handleList(argv);
  },
};
