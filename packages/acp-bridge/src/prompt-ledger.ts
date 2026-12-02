/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロンプト（1 回のユーザー入力＝1 ターン）の最終結果を記録する
// 「プロンプト台帳（prompt ledger）」の JSONL ファイル読み書きユーティリティ。
// - 書き込み: packages/cli/src/serve/prompt-terminal-ledger.ts の createPromptLedgerSink() が
//   appendPromptLedgerRecord() を包んで PromptLedgerSink としてブリッジ
//   （packages/acp-bridge/src/session-control-plane.ts の appendPromptLedgerBestEffort）に渡す。
// - 読み込み/照合: prompt-terminal-ledger.ts、restart-recovery-scan.ts、server/session-list.ts が
//   readPromptLedgerRecords() / danglingInFlightPromptIds() / recentPromptTerminalRecords() を使う。
// 意図的に同期 I/O（*Sync）を使っている。デーモン終了直前のフラッシュを確実にディスクへ書くため。

import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  type Stats,
} from 'node:fs';
import * as path from 'node:path';

/**
 * Per-session append-only ledger of prompt terminal outcomes.
 *
 * The daemon's turn terminal events (`turn_complete` / `turn_error`) are
 * synthesized at the SSE layer and never persisted, so after a daemon
 * restart a cold `POST /session/:id/load` replay carries no terminal
 * evidence and clients keyed on `promptId` can only answer "unknown". This
 * ledger closes that gap with a small sidecar JSONL file stored next to the
 * session transcript: one `in_flight` record when a prompt is admitted, one
 * terminal record when its formal terminal publishes (including the
 * close/kill/channel-crash/daemon-shutdown flushes).
 *
 * Records deliberately carry no prompt content — only ids, state, and
 * timestamps (privacy boundary; see
 * docs/design/2026-08-19-prompt-terminal-ledger-design.md).
 * This module is intentionally dependency-free beyond `node:fs`: the bridge
 * only writes; reads and reconciliation live in the serve layer.
 *
 * 日本語
 * セッションごとの、プロンプト終了結果の追記専用（append-only）台帳。
 *
 * デーモンのターン終了イベント（`turn_complete` / `turn_error`）は SSE 層で合成されるだけで
 * 永続化されないため、デーモン再起動後のコールドな `POST /session/:id/load` のリプレイには終了の
 * 証拠が含まれず、`promptId` をキーにするクライアントは「不明」としか答えられない。この台帳は
 * セッションのトランスクリプトの隣に置く小さなサイドカー JSONL ファイルでその穴を埋める:
 * プロンプトが受け付けられたときに `in_flight` レコードを 1 つ、正式な終了が発行されたときに
 * 終了レコードを 1 つ書く（close/kill/チャネルクラッシュ/デーモン停止時のフラッシュも含む）。
 *
 * レコードには意図的にプロンプト内容を含めない — ID、状態、タイムスタンプのみ（プライバシー境界。
 * docs/design/2026-08-19-prompt-terminal-ledger-design.md を参照）。
 * このモジュールは意図的に `node:fs` 以外に依存しない: ブリッジは書くだけで、
 * 読み込みと照合（reconciliation）は serve 層にある。
 */

// 【補足】プロンプト受付時に書く「実行中」レコード。v はスキーマバージョン（リテラル型 1）。
// at はミリ秒単位のタイムスタンプ（Date.now() 由来と推測）。
export interface PromptLedgerInFlightRecord {
  v: 1;
  promptId: string;
  state: 'in_flight';
  at: number;
  /**
   * Dispatch marker: uuid of the transcript's last record at admission.
   * The transcript is append-only, so any record after this marker was
   * written after admission — reconciliation requires at least one visible
   * write beyond it before attributing an outcome (an identity check immune
   * to clock skew; absent for records written before the marker existed).
   *
   * 日本語
   * ディスパッチマーカー: 受付時点でのトランスクリプトの最後のレコードの uuid。
   * トランスクリプトは追記専用なので、このマーカーより後のレコードは受付後に書かれたものである —
   * 照合では、結果を帰属させる前に、これより後に少なくとも 1 つの可視の書き込みがあることを要求する
   * （時計のずれの影響を受けない同一性チェック。マーカー導入前に書かれたレコードには存在しない）。
   */
  tailUuid?: string;
}

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// completed=正常終了、cancelled=ユーザー取消、error=エラー、interrupted=デーモン停止等による中断。
export type PromptLedgerTerminalState =
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'interrupted';

// 【補足】プロンプト終了時に書く「終了」レコード。`terminal` プロパティの有無で in_flight と区別する。
export interface PromptLedgerTerminalRecord {
  v: 1;
  promptId: string;
  terminal: PromptLedgerTerminalState;
  /** Machine-readable cause: `daemon_shutdown`, `channel_closed`, `daemon_lost`, ... （機械可読な原因コード） */
  code?: string;
  stopReason?: string;
  at: number;
}

// 【補足】台帳の 1 行は 2 種類のどちらか（判別可能なユニオン型）。
export type PromptLedgerRecord =
  | PromptLedgerInFlightRecord
  | PromptLedgerTerminalRecord;

// 【補足】型ガード関数。戻り値型 `record is PromptLedgerTerminalRecord` により、true を返した分岐では
// TypeScript が record を終了レコード型として扱う（Java の instanceof + キャストを 1 つにしたもの）。
export function isPromptLedgerTerminalRecord(
  record: PromptLedgerRecord,
): record is PromptLedgerTerminalRecord {
  return 'terminal' in record;
}

/** Append one record as a JSON line. Synchronous by design: the
 * daemon-shutdown flush must land before process exit. Throws on I/O
 * failure; callers own the best-effort policy.
 * 日本語: レコードを 1 行の JSON として追記する。設計上あえて同期処理: デーモン停止時のフラッシュは
 * プロセス終了前にディスクへ書き込まれなければならないため。I/O 失敗時は例外を投げる。
 * ベストエフォート（失敗を握りつぶすか）の方針は呼び出し側が決める。 */
export function appendPromptLedgerRecord(
  filePath: string,
  record: PromptLedgerRecord,
): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  sealTornTailSync(filePath);
  // Owner-only at creation (mode applies only to the creating call):
  // the ledger holds per-prompt activity metadata and must follow the
  // transcript's 0o600 convention rather than the umask default.
  // 日本語
  // 作成時に所有者のみ読み書き可能にする（mode はファイルを新規作成する呼び出しにのみ適用される）:
  // 台帳はプロンプトごとの活動メタデータを持つので、umask の既定ではなくトランスクリプトと同じ
  // 0o600 の慣例に従う必要がある。
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/**
 * Seal a torn tail left by a crash mid-append: when the file is non-empty
 * and its last byte is not a newline, the next append would fuse with the
 * truncated line and the reader would drop BOTH records (the fused line
 * fails JSON parsing). A leading newline keeps the torn fragment droppable
 * and the new record intact. Missing files need no seal.
 *
 * 日本語
 * 追記中のクラッシュで残った「破れた末尾（torn tail）」を封じる: ファイルが空でなく最後のバイトが
 * 改行でない場合、次の追記は途中で切れた行とくっついてしまい、読み手は両方のレコードを捨てることになる
 * （くっついた行は JSON パースに失敗するため）。先頭に改行を入れておけば、破れた断片は捨てられる
 * ままで、新しいレコードは無傷で残る。ファイルが無い場合は封じる必要がない。
 * 【補足】手順: stat でサイズ確認 → 最後の 1 バイトだけ読む → 0x0a（'\n'）でなければ改行を追記。
 */
function sealTornTailSync(filePath: string): void {
  let stats: Stats;
  try {
    stats = statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stats.size === 0) return;
  const fd = openSync(filePath, 'r');
  try {
    const lastByte = Buffer.alloc(1);
    const bytesRead = readSync(fd, lastByte, 0, 1, stats.size - 1);
    if (bytesRead === 1 && lastByte[0] !== 0x0a) {
      appendFileSync(filePath, '\n', 'utf8');
    }
  } finally {
    closeSync(fd);
  }
}

// 【補足】JSON.parse した任意の値を検証し、正しい台帳レコードに正規化する（不正なら undefined）。
// 未知のフィールドは捨て、既知のフィールドだけで新しいオブジェクトを組み立て直す。
// `...(cond ? { x } : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定番イディオム。
function coercePromptLedgerRecord(
  value: unknown,
): PromptLedgerRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const promptId = record['promptId'];
  const at = record['at'];
  if (record['v'] !== 1 || typeof promptId !== 'string') return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (record['state'] === 'in_flight') {
    const tailUuid = record['tailUuid'];
    return {
      v: 1,
      promptId,
      state: 'in_flight',
      ...(typeof tailUuid === 'string' && tailUuid.length > 0
        ? { tailUuid }
        : {}),
      at,
    };
  }
  const terminal = record['terminal'];
  if (
    terminal !== 'completed' &&
    terminal !== 'cancelled' &&
    terminal !== 'error' &&
    terminal !== 'interrupted'
  ) {
    return undefined;
  }
  const code = record['code'];
  const stopReason = record['stopReason'];
  return {
    v: 1,
    promptId,
    terminal,
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof stopReason === 'string' ? { stopReason } : {}),
    at,
  };
}

/** Options for {@link readPromptLedgerRecords}. （readPromptLedgerRecords のオプション） */
export interface ReadPromptLedgerOptions {
  /**
   * Read at most this many trailing bytes instead of the whole file. The
   * first line of the window is dropped (the window start can tear a line
   * in half), so callers must size the window for the records they need.
   * Used by the per-request load path to avoid reading and parsing the
   * entire ledger of a long session.
   *
   * 日本語
   * ファイル全体ではなく、末尾から最大でこのバイト数だけを読む。ウィンドウの開始位置は行を途中で
   * 切る可能性があるため、ウィンドウ内の最初の行は捨てられる。したがって呼び出し側は必要なレコード数に
   * 見合うウィンドウサイズを指定しなければならない。リクエストごとのロード経路で、長いセッションの
   * 台帳全体を読んでパースするのを避けるために使う。
   */
  tailBytes?: number;
}

/**
 * Read all records in file order. A torn tail (crash mid-append) or any
 * malformed line is dropped rather than fatal: the ledger is advisory
 * evidence, and reconciliation treats "unreadable" the same as "absent"
 * (fail-closed). Only ENOENT maps to an empty ledger; other I/O errors
 * propagate to the caller.
 *
 * With `options.tailBytes`, files larger than the window are read from the
 * tail only; the first line inside the window is always dropped because the
 * window start may fall mid-line.
 *
 * 日本語
 * すべてのレコードをファイル順に読む。破れた末尾（追記中のクラッシュ）や不正な行は致命的エラーに
 * せず捨てる: 台帳は参考程度の証拠であり、照合では「読めない」を「存在しない」と同じに扱う
 * （fail-closed: 疑わしいときは安全側に倒す）。空の台帳として扱うのは ENOENT（ファイル無し）だけで、
 * それ以外の I/O エラーは呼び出し元に伝播する。
 *
 * `options.tailBytes` を指定した場合、ウィンドウより大きいファイルは末尾だけを読む。
 * ウィンドウの開始位置が行の途中に来る可能性があるため、ウィンドウ内の最初の行は常に捨てる。
 */
export function readPromptLedgerRecords(
  filePath: string,
  options?: ReadPromptLedgerOptions,
): PromptLedgerRecord[] {
  let contents: string;
  let dropFirstLine = false;
  try {
    const tailBytes = options?.tailBytes;
    if (tailBytes === undefined) {
      contents = readFileSync(filePath, 'utf8');
    } else {
      const size = statSync(filePath).size;
      if (size <= tailBytes) {
        contents = readFileSync(filePath, 'utf8');
      } else {
        const fd = openSync(filePath, 'r');
        try {
          const buffer = Buffer.alloc(tailBytes);
          const bytesRead = readSync(
            fd,
            buffer,
            0,
            tailBytes,
            size - tailBytes,
          );
          // A UTF-8 sequence torn at the window start is replaced with
          // U+FFFD by toString; that torn first line is dropped below anyway.
          // 日本語
          // ウィンドウ開始位置で途中から切れた UTF-8 のバイト列は toString で U+FFFD（置換文字）に
          // 置き換えられるが、その破れた最初の行はどのみち下で捨てられる。
          contents = buffer.subarray(0, bytesRead).toString('utf8');
          dropFirstLine = true;
        } finally {
          closeSync(fd);
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  // 【補足】1 行ずつ JSON.parse → coerce。パース失敗や検証失敗の行は黙ってスキップする。
  const records: PromptLedgerRecord[] = [];
  const lines = contents.split('\n');
  for (let i = dropFirstLine ? 1 : 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = coercePromptLedgerRecord(parsed);
    if (record !== undefined) records.push(record);
  }
  return records;
}

/**
 * promptIds whose latest record is still `in_flight` (no terminal followed),
 * in first-appearance order. Later records supersede earlier ones for the
 * same promptId, so a reconciliation append or a duplicate write is
 * naturally idempotent on the read side.
 *
 * 日本語
 * 最新のレコードがまだ `in_flight` のまま（後に終了レコードが続かない）promptId を、初出順に返す。
 * 同じ promptId については後のレコードが前のレコードを上書きするので、照合による追記や重複書き込みは
 * 読み取り側で自然に冪等（何度やっても同じ結果）になる。
 * 【補足】JS の Map は挿入順を保持し、既存キーへの set は順序を変えない（Java の LinkedHashMap に相当）。
 * これが「初出順」を保証している。デーモン再起動後に中断されたプロンプトを見つけるのに使われる。
 */
export function danglingInFlightPromptIds(
  records: readonly PromptLedgerRecord[],
): string[] {
  const latest = new Map<string, PromptLedgerRecord>();
  for (const record of records) {
    latest.set(record.promptId, record);
  }
  const dangling: string[] = [];
  for (const [promptId, record] of latest) {
    if (!isPromptLedgerTerminalRecord(record)) dangling.push(promptId);
  }
  return dangling;
}

/** Cap for terminal records embedded in a load response. （ロード応答に埋め込む終了レコード数の上限） */
const PROMPT_TERMINALS_RESPONSE_LIMIT = 64;

/** The most recent terminal records (file order), up to the response cap. （応答上限までの、最新の終了レコード群（ファイル順）） */
export function recentPromptTerminalRecords(
  records: readonly PromptLedgerRecord[],
): PromptLedgerTerminalRecord[] {
  const terminals = records.filter(isPromptLedgerTerminalRecord);
  return terminals.length <= PROMPT_TERMINALS_RESPONSE_LIMIT
    ? terminals
    : terminals.slice(-PROMPT_TERMINALS_RESPONSE_LIMIT);
}
