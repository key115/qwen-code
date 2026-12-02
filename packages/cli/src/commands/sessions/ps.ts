/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen sessions ps` — list registered and managed Qwen Code sessions.
 *
 * The sibling `qwen sessions list` walks saved transcripts. This command shows
 * live registry records and Agent View records marked `managed`. The latter are
 * persistent records, not a liveness claim.
 */
// qwen sessions ps は、登録されている Qwen Code セッションと管理対象セッションを一覧にする。
// 保存済みの会話記録をたどる sessions list とは別に、ここでは稼働中のレジストリ記録と Agent View で managed とされた記録を表示する。
// 後者は永続記録で、現時点での稼働を示すものではない。

import type { CommandModule, Argv } from 'yargs';
import {
  describeSessionKind,
  listLiveSessions,
  type SessionRegistryRecord,
} from '@qwen-code/qwen-code-core';
import stringWidth from 'string-width';
import { listAgentViewSessionStates } from '../../agent-view/supervisor-store.js';
import {
  sanitizeTerminalText,
  truncateToWidth,
} from '../../ui/utils/textUtils.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: `qwen sessions ps` の実装（Unix の ps コマンドのセッション版）。
// packages/cli/src/commands/sessions.ts で `qwen sessions` のサブコマンドとして登録される。
// 2 種類のデータを並行に集めて表示する:
//   1. listLiveSessions()（packages/core/src/services/session-registry.ts）… 稼働中プロセスが
//      書いたレジストリ記録。死んだプロセスの記録はそこで除外・掃除される。
//   2. listAgentViewSessionStates()（packages/cli/src/agent-view/supervisor-store.ts）… Agent View の
//      状態ファイルのうち ownership が 'managed' のもの。
// 表示は表形式（既定）か JSON Lines（--json）。

/** Fixed column widths for the human-readable table (exported for tests). */
// 利用者向けの表の固定列幅。
// テストで使えるようにエクスポートする。
export const NAME_COL = 22;
/** Wide enough for the longest kind this build writes (`headless`). */
// このビルドが書き出す最長の種類名 headless が収まる幅。
export const KIND_COL = 10;
export const PID_COL = 9;
export const AGE_COL = 10;

interface PsArgs {
  json?: boolean;
}

// 【補足】Agent View の管理対象セッションから表示に必要な 2 項目だけを抜き出した形。
interface ManagedSession {
  sessionId: string;
  cwd: string;
}

/**
 * Sanitize a record field for terminal output.
 *
 * `cwd` and `name` are written by another process, so they are
 * attacker-influenced: an ANSI sequence could repaint the table, a bare
 * control byte could misalign it, and a bidi override (Trojan Source,
 * CVE-2021-42572) could make a directory render as a path that does not
 * exist. `sanitizeTerminalText` is the single source of truth for all
 * three classes; it deliberately preserves TAB and LF for multi-line
 * render sites, so a one-line table cell drops those two on top of it.
 */
// レコードのフィールドを端末表示に適した形にする。
// cwd と name は他のプロセスが書き込む値なので、ANSI シーケンスによる表の書き換え、制御バイトによる列ずれ、双方向文字によるパスの偽装（Trojan Source、CVE-2021-42572）を考慮する。
// これらの処理は sanitizeTerminalText に集約している。
// 複数行の表示用にその関数が残す TAB と LF は、1行分のセルではさらに取り除く。
function sanitize(value: string): string {
  return sanitizeTerminalText(value).replace(/[\t\n]/g, '');
}

function padDisplay(str: string, width: number): string {
  const currentWidth = stringWidth(str);
  if (currentWidth >= width) return str;
  return str + ' '.repeat(width - currentWidth);
}

/**
 * Render an age as a short, human-scannable string.
 *
 * A negative delta means the record's clock ran ahead of ours (a paused
 * VM, a corrected clock). Showing "-3m" reads as a bug, so clamp to 0.
 */
// 経過時間をひと目で分かる短い文字列にする。
// 差が負の場合は、VM の一時停止や時計の修正などによって記録側の時計が進んでいる。
// 「-3m」のような表示は不具合に見えるので0に丸める。
export function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

// 【補足】表形式の出力。管理対象（managed）の行を先に、稼働中レジストリの行を後に出す。
// managed は永続記録で PID や起動時刻を持たないため、PID と AGE は '-' と表示する。
// now を引数で受け取るのは、テストで時刻を固定できるようにするため【推測】。
function outputHuman(
  records: SessionRegistryRecord[],
  managed: ManagedSession[],
  now: number,
): void {
  writeStdoutLine(
    padDisplay('NAME', NAME_COL) +
      padDisplay('KIND', KIND_COL) +
      padDisplay('PID', PID_COL) +
      padDisplay('AGE', AGE_COL) +
      'DIRECTORY',
  );
  for (const session of managed) {
    writeStdoutLine(
      padDisplay(
        truncateToWidth(sanitize(session.sessionId), NAME_COL - 2),
        NAME_COL,
      ) +
        padDisplay('managed', KIND_COL) +
        padDisplay('-', PID_COL) +
        padDisplay('-', AGE_COL) +
        sanitize(session.cwd),
    );
  }
  for (const record of records) {
    writeStdoutLine(
      padDisplay(
        truncateToWidth(sanitize(record.name), NAME_COL - 2),
        NAME_COL,
      ) +
        // Truncated for the same reason NAME is: a newer build may write
        // a longer kind than any this one knows, and one over-wide cell
        // would misalign every column after it. Not sanitized — unlike
        // NAME and DIRECTORY, the read guard already bounds `kind` to
        // lowercase ASCII, digits and dashes.
        // NAME と同じ理由で長い種類名も切り詰める。
        // 新しいビルドで長い名前が追加されても後続の列をずらさないため。
        // NAME や DIRECTORY と異なり、kind は読み取り時点で ASCII 小文字、数字、ハイフンに制限されているので、端末用の無害化は不要。
        padDisplay(
          truncateToWidth(describeSessionKind(record.kind), KIND_COL - 2),
          KIND_COL,
        ) +
        padDisplay(String(record.pid), PID_COL) +
        padDisplay(formatAge(now - record.startedAt), AGE_COL) +
        sanitize(record.cwd),
    );
  }
}

// 【補足】Agent View の状態を読み、managed のものだけを返す。読めなくてもコマンド全体は
// 失敗させず、警告を stderr に出して空配列を返す（稼働中セッションの一覧は表示できるように）。
// エラーメッセージにもファイル由来の文字列が含まれ得るので sanitize() する。
async function readManagedSessions(): Promise<ManagedSession[]> {
  try {
    return (await listAgentViewSessionStates())
      .filter((state) => state.ownership === 'managed')
      .map(({ sessionId, activeCwd }) => ({ sessionId, cwd: activeCwd }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    writeStderrLine(
      `Managed sessions could not be listed: ${sanitize(reason)}`,
    );
    return [];
  }
}

// 【補足】コマンド本体。ignoreBrokenPipe() は `qwen sessions ps | head` のように出力先が先に
// 閉じても EPIPE エラーで異常終了しないようにする。2 つの取得処理は Promise.all で並行実行する
// （分割代入 `const [a, b] = ...` で結果を順に受け取る）。
async function handlePs(argv: PsArgs): Promise<void> {
  ignoreBrokenPipe();
  // listLiveSessions reports "cannot look" as "no peers" rather than
  // throwing, so there is no failure path to surface here.
  // listLiveSessions は確認できないときも例外を出さず「相手なし」として返すため、ここで報告する失敗経路はない。
  const [records, managed] = await Promise.all([
    listLiveSessions(),
    readManagedSessions(),
  ]);

  if (argv.json) {
    // 【補足】`{ ...record, ipcToken: undefined }` はスプレッドでコピーしたうえで ipcToken を
    // undefined に上書きする。JSON.stringify は値が undefined のキーを出力しないので、
    // 結果としてトークンだけが JSON から消える。
    for (const session of managed) {
      writeStdoutLine(JSON.stringify({ ...session, managed: true }));
    }
    for (const record of records) {
      // Deliberately raw: field values are emitted exactly as recorded,
      // with none of the table path's terminal sanitization. That keeps
      // the output honest data for tooling (and matches the sibling
      // `sessions list --json`); consumers that RENDER these values in a
      // terminal own the sanitization. The inbox token is the one
      // exception — a credential, not data: tooling that really needs it
      // can read the record file, but it must not spill into logs and
      // pipelines by default.
      // JSON の各フィールドは記録にある値をそのまま出力する。
      // 表向けの端末用整形を適用しないため、sessions list --json と同じく他のツールが正確なデータを取得できる。
      // 端末に描画する側が表示を安全にする処理を受け持つ。
      // 例外は認証情報である受信箱のトークンで、必要なツールは記録ファイルから読めるが、通常のログやパイプラインには混ぜない。
      writeStdoutLine(JSON.stringify({ ...record, ipcToken: undefined }));
    }
    return;
  }

  if (records.length === 0 && managed.length === 0) {
    writeStdoutLine(
      'No Qwen Code sessions are registered or managed right now.',
    );
    return;
  }

  outputHuman(records, managed, Date.now());
}

export const psCommand: CommandModule<unknown, PsArgs> = {
  command: 'ps',
  describe: 'List registered and managed Qwen Code sessions',
  builder: (yargs: Argv) =>
    yargs.option('json', {
      type: 'boolean',
      describe: 'Output as JSON Lines',
      default: false,
    }),
  handler: async (argv) => {
    await handlePs(argv);
  },
};
