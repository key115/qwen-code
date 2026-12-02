/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Runtime status sidecar for an active interactive Qwen Code session.
 *
 * This module writes a small JSON file alongside the session's chat log
 * while an interactive session is alive. It exists so that **external**
 * tools (terminal multiplexers, tab managers, IDE integrations,
 * observability daemons) can answer the question:
 *
 *     "Which Qwen Code session is the running PID X serving?"
 *
 * The CLI does not embed the session id in `argv` for fresh
 * (non-resumed) sessions, and the OS process title can be truncated, so
 * a side-channel file that records the explicit
 * `(pid, session_id, work_dir, ...)` tuple is the most reliable
 * cross-platform signal.
 *
 * Lifecycle:
 * - Written on session start (clean launch or resume); the resume case
 *   atomically overwrites whatever the previous PID wrote.
 * - **Not** deleted on clean `/quit` or on crash. From an external
 *   observer's standpoint the recorded PID no longer exists in either
 *   case. Check both liveness and `proc_start` when present: a recycled
 *   PID can otherwise make an old record look live.
 * - `clearRuntimeStatus` exists for the narrow case where the same PID
 *   keeps running while no longer serving the recorded session
 *   (e.g. a hypothetical future mode-switch). Not currently invoked.
 *
 * The file is written via `atomicWriteJSON` (write-to-temp + rename,
 * with in-place fallback when ownership differs).
 * The schema is small and stable; external consumers should treat
 * unknown fields as forward-compatible additions.
 */

// 日本語（上のヘッダー内の英語説明の訳）
// 実行中の対話型 Qwen Code セッションのためのランタイム状態サイドカー（補助ファイル）。
//
// このモジュールは、対話型セッションが生きている間、セッションのチャットログの隣に小さな JSON ファイルを
// 書き込む。これは **外部の** ツール（ターミナルマルチプレクサ、タブマネージャー、IDE 連携、
// 監視デーモン）が次の問いに答えられるようにするために存在する:
//
//     「実行中の PID X はどの Qwen Code セッションを担当しているのか？」
//
// CLI は新規の（再開ではない）セッションではセッション ID を `argv` に埋め込まず、OS のプロセスタイトルは
// 切り詰められることがあるので、明示的な `(pid, session_id, work_dir, ...)` の組を記録した
// サイドチャネルのファイルが、プラットフォームをまたいで最も信頼できる手がかりになる。
//
// ライフサイクル:
// - セッション開始時（通常の起動または再開）に書き込む。再開の場合は、以前の PID が書いたものを
//   アトミックに上書きする。
// - 正常な `/quit` やクラッシュでは削除 **しない**。外部の観測者から見れば、どちらの場合も記録された
//   PID はもう存在しない。生存確認に加え、`proc_start` があればそれも確認すること: そうしないと、
//   再利用された PID によって古い記録が生きているように見えてしまう。
// - `clearRuntimeStatus` は、同じ PID が動き続けたまま、記録されたセッションをもう担当しなくなるという
//   狭いケース（例: 仮定上の将来のモード切り替え）のために存在する。現在は呼ばれていない。
//
// ファイルは `atomicWriteJSON`（一時ファイルに書いてからリネーム。所有者が異なる場合はその場での
// 書き込みにフォールバック）で書き込む。スキーマは小さく安定しており、外部の利用者は未知のフィールドを
// 前方互換な追加として扱うべきである。
//
// 【注意: 実装との差異】上の説明では clearRuntimeStatus は「現在は呼ばれていない」とあるが、実際には
// packages/core/src/config/config.ts のセッション切り替え処理（/clear などで新しいセッション ID に
// 切り替わるとき）で、古いサイドカーを消してから新しいものを書き込むために呼ばれている。
//
// 【補足】このファイルの役割: 上記サイドカー（runtime.json）の書き込み・読み取り・削除を行う。
// 書き込み側: packages/core/src/config/config.ts（セッション開始時・startNewSession() での切り替え時）、
// packages/cli/src/ui/opentui/opentui-runtime.ts。
// 読み取り側: packages/core/src/services/sessionService.ts（セッション一覧などで実行中かを判定）、
// packages/core/src/services/worktreeSessionService.ts。
// 生存確認用のトークン（proc_start, pid_ns）は packages/core/src/utils/process-liveness.ts が提供する。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteJSON } from './atomicFileWrite.js';
import { readPidNamespaceId, readProcStartToken } from './process-liveness.js';

// 【補足】ファイル形式のバージョン。読み取り時に一致しなければ「理解できない形式」として無視する。
export const RUNTIME_STATUS_SCHEMA_VERSION = 1;

/** Snapshot of a live Qwen Code session process for external observers. （外部の観測者向けの、生きている Qwen Code セッションプロセスのスナップショット） */
export interface RuntimeStatus {
  schemaVersion: number;
  pid: number;
  /** Identity of the recorded PID; null when the platform has no token. （記録された PID の同一性トークン。プラットフォームにトークンが無ければ null） */
  procStart: string | null;
  /**
   * PID-namespace identity of the writer (see `readPidNamespaceId`); null
   * when the platform does not expose it or the record predates the field.
   * A PID number and its `procStart` token only identify a process within
   * the namespace that assigned them, so a reader in a different namespace
   * must not judge this record by its own `/proc`.
   *
   * 日本語
   * 書き込んだプロセスの PID 名前空間の識別子（`readPidNamespaceId` 参照）。プラットフォームが公開して
   * いない場合や、このフィールドより古い記録の場合は null。PID 番号とその `procStart` トークンは、
   * それらを割り当てた名前空間の中でしかプロセスを特定できないので、異なる名前空間にいる読み取り側は
   * 自分の `/proc` でこの記録を判断してはならない。
   * 【補足】コンテナ（PID 名前空間が分かれた環境）の内外で同じ PID 番号が別プロセスを指すことへの対策。
   */
  pidNs: number | null;
  sessionId: string;
  workDir: string;
  hostname: string;
  /** Epoch seconds (with sub-second precision). Matches kimi-cli's format. （エポック秒（1 秒未満の精度付き）。kimi-cli の形式に合わせている） */
  startedAt: number;
  qwenVersion: string | null;
}

/**
 * On-disk JSON shape. Keys are snake_case to match the cross-tool
 * convention established by kimi-cli's `runtime.json`, so external
 * observers can use one parser for both ecosystems.
 *
 * 日本語
 * ディスク上の JSON の形。キーは kimi-cli の `runtime.json` が確立したツール横断の慣習に合わせて
 * snake_case にしており、外部の観測者が両方のエコシステムで 1 つのパーサーを使えるようにしている。
 */
interface RuntimeStatusOnDisk {
  schema_version: number;
  pid: number;
  proc_start: string | null;
  pid_ns: number | null;
  session_id: string;
  work_dir: string;
  hostname: string;
  started_at: number;
  qwen_version: string | null;
}

// 【補足】writeRuntimeStatus に渡す項目。省略可能な項目は関数内で既定値が補われる。
export interface WriteRuntimeStatusFields {
  sessionId: string;
  workDir: string;
  /** Defaults to `process.pid`. （既定は `process.pid`） */
  pid?: number;
  /**
   * Defaults to the platform token for `pid`. Tests and trusted records can
   * override it; `null` means no identity token is available.
   *
   * 日本語
   * 既定は `pid` に対するプラットフォームのトークン。テストや信頼できる記録では上書きでき、
   * `null` は同一性トークンが利用できないことを意味する。
   */
  procStart?: string | null;
  /**
   * Defaults to the local PID-namespace id. Tests and trusted records can
   * override it; `null` means no namespace identity is available.
   *
   * 日本語
   * 既定はローカルの PID 名前空間 ID。テストや信頼できる記録では上書きでき、
   * `null` は名前空間の同一性が利用できないことを意味する。
   */
  pidNs?: number | null;
  /** Defaults to `null`. Pass the value of `getCliVersion()`. （既定は `null`。`getCliVersion()` の値を渡すこと） */
  qwenVersion?: string | null;
}

/**
 * Write the runtime status file at `filePath`.
 *
 * The parent directory is created on demand. Exceptions propagate to
 * the caller; callers that want best-effort semantics should wrap in
 * a try/catch.
 *
 * 日本語
 * `filePath` にランタイム状態ファイルを書き込む。
 *
 * 親ディレクトリは必要に応じて作成する。例外は呼び出し元にそのまま伝わるので、ベストエフォートの
 * 動作にしたい呼び出し元は try/catch で包むこと。
 * 【補足】戻り値は書き込んだファイルパス。
 */
export async function writeRuntimeStatus(
  filePath: string,
  fields: WriteRuntimeStatusFields,
): Promise<string> {
  const pid = fields.pid ?? process.pid;
  let procStart = fields.procStart;
  if (procStart === undefined) {
    procStart = readProcStartToken(pid);
    // Startup registration runs under fd pressure, and boot-id read failures
    // are never cached, so one retry is what the sibling writers rely on to
    // recover instead of persisting a null token for the whole session.
    //
    // 日本語
    // 起動時の登録はファイルディスクリプタ（fd）が逼迫した状況で走ることがあり、boot-id の読み取り失敗は
    // キャッシュされないので、兄弟の書き込み処理と同様に 1 回だけ再試行して、セッション全体で null の
    // トークンを保存してしまう代わりに回復させる。
    if (procStart === null && process.platform === 'linux') {
      procStart = readProcStartToken(pid);
    }
  }
  let pidNs = fields.pidNs;
  if (pidNs === undefined) {
    pidNs = readPidNamespaceId();
    // Same transient fd-pressure window as the start token above; one retry
    // mirrors the sibling writers. A null namespace is tolerated here (unlike
    // the session registry): runtime.json is never swept by this writer, and
    // readers fall back to the proc_start comparison for namespace-less records.
    //
    // 日本語
    // 上の開始トークンと同じ一時的な fd 逼迫の時間帯への対策で、1 回の再試行は兄弟の書き込み処理に倣う。
    // （セッションレジストリと違い）ここでは null の名前空間を許容する: runtime.json はこの書き込み側では
    // 掃除されることが無く、読み取り側は名前空間の無い記録については proc_start の比較にフォールバックする。
    if (pidNs === null && process.platform === 'linux') {
      pidNs = readPidNamespaceId();
    }
  }
  // 【補足】ディスク上の snake_case 形式に変換する。started_at は Date.now()（ミリ秒）を秒に換算した小数。
  const payload: RuntimeStatusOnDisk = {
    schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
    pid,
    proc_start: procStart,
    pid_ns: pidNs,
    session_id: fields.sessionId,
    work_dir: fields.workDir,
    hostname: os.hostname(),
    started_at: Date.now() / 1000,
    qwen_version: fields.qwenVersion ?? null,
  };

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteJSON(filePath, payload);
  return filePath;
}

/**
 * Read the runtime status file at `filePath`, if present.
 *
 * Returns `null` if the file is missing, malformed (truncated UTF-8,
 * invalid JSON, non-object payload, wrong field types), or written by a
 * schema version this code does not understand. The function never
 * coerces null/array/object into a string just to satisfy the
 * dataclass.
 *
 * Note: a returned record only proves that *some* Qwen Code process
 * once claimed this session. The PID may already be dead (clean quit
 * or crash) or reused. Consumers must verify liveness and, when
 * `procStart` is non-null, process identity before treating the record
 * as a currently-running session.
 *
 * 日本語
 * `filePath` のランタイム状態ファイルがあれば読み取る。
 *
 * ファイルが無い、不正な形式（切り詰められた UTF-8、不正な JSON、オブジェクト以外の内容、フィールドの
 * 型の誤り）、またはこのコードが理解できないスキーマバージョンで書かれている場合は `null` を返す。
 * この関数は、データクラスを満たすためだけに null/配列/オブジェクトを文字列へ強制変換することは決してしない。
 *
 * 注: 返された記録は、*何らかの* Qwen Code プロセスがかつてこのセッションを名乗ったことを示すに過ぎない。
 * その PID はすでに終了している（正常終了またはクラッシュ）か、再利用されているかもしれない。利用者は、
 * その記録を現在実行中のセッションとして扱う前に、生存確認と、`procStart` が null でなければ
 * プロセスの同一性を検証しなければならない。
 * 【補足】options.signal（AbortSignal）で読み取り途中のキャンセルに対応する。中断された場合は
 * null を返すのではなく throwIfAborted() で例外を投げる。
 */
export async function readRuntimeStatus(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<RuntimeStatus | null> {
  let raw: string;
  try {
    options.signal?.throwIfAborted();
    raw = options.signal
      ? await fs.readFile(filePath, {
          encoding: 'utf-8',
          signal: options.signal,
        })
      : await fs.readFile(filePath, 'utf-8');
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
  options.signal?.throwIfAborted();

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  options.signal?.throwIfAborted();

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const obj = data as Record<string, unknown>;

  // Schema gate first: an unknown schema_version is not our concern.
  // まずスキーマで門前払いする: 未知の schema_version は扱わない。
  if (obj['schema_version'] !== RUNTIME_STATUS_SCHEMA_VERSION) {
    return null;
  }

  const schemaVersion = obj['schema_version'];
  const pid = obj['pid'];
  const procStart = obj['proc_start'];
  const pidNs = obj['pid_ns'];
  const sessionId = obj['session_id'];
  const workDir = obj['work_dir'];
  const hostname = obj['hostname'];
  const startedAt = obj['started_at'];
  const qwenVersion = obj['qwen_version'];

  if (!isFiniteInteger(schemaVersion)) return null;
  if (!isFiniteInteger(pid)) return null;
  if (procStart !== undefined && procStart !== null) {
    // An empty token is not a readable identity: it would always mismatch the
    // current token and judge a live session dead. Treat it as malformed.
    // 空のトークンは読み取り可能な同一性ではない: 常に現在のトークンと一致せず、生きているセッションを
    // 終了済みと判断してしまう。不正な形式として扱う。
    if (typeof procStart !== 'string' || procStart.length === 0) return null;
  }
  if (pidNs !== undefined && pidNs !== null && !isFiniteInteger(pidNs)) {
    return null;
  }
  if (typeof sessionId !== 'string') return null;
  if (typeof workDir !== 'string') return null;
  if (typeof hostname !== 'string') return null;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
    return null;
  }
  if (qwenVersion !== null && typeof qwenVersion !== 'string') return null;

  return {
    schemaVersion,
    pid,
    procStart: procStart ?? null,
    pidNs: pidNs ?? null,
    sessionId,
    workDir,
    hostname,
    startedAt,
    qwenVersion,
  };
}

/**
 * Remove the runtime status file at `filePath`, if present.
 *
 * Intentionally **not** called on `/quit` — an external observer should
 * combine PID liveness with `proc_start`, which is enough to recognize
 * the exited process even if its PID is later reused. This helper exists
 * for the narrow case where the **same process continues running** but
 * stops serving the recorded session.
 *
 * Safe to call multiple times and on paths that no longer exist;
 * `ENOENT` and other `OSError`-class failures are swallowed so cleanup
 * cannot disrupt the surrounding control flow.
 *
 * 日本語
 * `filePath` のランタイム状態ファイルがあれば削除する。
 *
 * 意図的に `/quit` では **呼ばない** — 外部の観測者は PID の生存確認と `proc_start` を組み合わせるべきで、
 * それで後に PID が再利用されても終了したプロセスを見分けられる。このヘルパーは、**同じプロセスが
 * 動き続けたまま** 記録されたセッションの担当をやめるという狭いケースのために存在する。
 *
 * 何度呼んでも、もう存在しないパスに対して呼んでも安全である。`ENOENT` やその他の `OSError` 系の
 * 失敗は握りつぶすので、後片付けが周囲の制御フローを乱すことはない。
 * 【補足】呼び出し元: packages/core/src/config/config.ts（セッション切り替え時に古いサイドカーを削除）。
 */
export async function clearRuntimeStatus(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch {
    // ignored: best-effort cleanup （無視: ベストエフォートの後片付け）
  }
}

// 【補足】整数の number かを判定する型ガード（NaN や小数は false）。
function isFiniteInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}
