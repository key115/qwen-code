/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getGlobalQwenDir, getWorkspaceScopeDirName } from './paths.js';
import { sanitizeLogText } from './sanitize.js';

// 【補足】このファイルの役割: チャネルの動作記録（イベントジャーナル）を JSON Lines 形式のファイルに
// 追記し、管理画面向けに新しい順で読み出す。診断用の「末尾ログ」であり会話履歴ではないため、
// メッセージ本文は保存せずルーティング判断や ID だけを残す。
//   - 書き込み: packages/channels/base/src/ChannelBase.ts が appendChannelEvent() を呼ぶ（同期 I/O）。
//   - 読み出し: packages/cli/src/serve/routes/workspace-channel-management.ts（qwen serve デーモンの
//     管理 API ルート）が readChannelEvents() を呼ぶ（非同期・チャンク読み込み）。
// 保存先: ~/.qwen/channels/<ワークスペーススコープ名>/<チャネル名>-<ハッシュ>-channel-events.jsonl
// 1 MiB を超えると `.1` にローテーションし、1 世代だけ保持する。

/**
 * One bounded, append-only record of what a Channel did: an inbound message it
 * accepted or skipped, a publication outcome, an inbound task transition, or a
 * poll result. Records carry routing decisions and identifiers only — never
 * message text — so the journal cannot become a second copy of conversation
 * history.
 *
 * 日本語
 * チャネルが行ったことを表す、サイズ上限付きの追記専用レコード 1 件: 受け付けた/スキップした受信メッセージ、
 * 送信（公開）結果、受信タスクの状態遷移、ポーリング結果のいずれか。レコードにはルーティング判断と識別子だけを
 * 載せ、メッセージ本文は決して載せない。これによりジャーナルが会話履歴の 2 つ目のコピーになることを防ぐ。
 *
 * 【補足】`as const` を付けると配列が読み取り専用のタプル型になり、`(typeof X)[number]` で
 * 'inbound' | 'outbound' | 'task' | 'poll' というユニオン型を取り出せる。値の一覧と型を 1 か所で定義する定番パターン
 * （Java の enum の values() と型を同時に得るイメージ）。
 */
export const CHANNEL_EVENT_TYPES = [
  'inbound',
  'outbound',
  'task',
  'poll',
] as const;
export type ChannelEventType = (typeof CHANNEL_EVENT_TYPES)[number];

// 【補足】文字列フィールドの最大長、detail のキー数上限、1 回の読み出しで返す最大件数。
export const CHANNEL_EVENT_MAX_TEXT = 200;
export const CHANNEL_EVENT_MAX_DETAIL_KEYS = 12;
export const CHANNEL_EVENT_MAX_READ = 500;
/**
 * A Channel identity is matched against the name the management API accepted,
 * which allows up to 255 UTF-8 bytes. Code points never exceed bytes, so this
 * cap keeps every legal name intact; only the UI shortens it for display.
 *
 * 日本語
 * チャネルの識別名は管理 API が受け付けた名前と照合され、その名前は最大 255 UTF-8 バイトまで許される。
 * コードポイント数がバイト数を超えることはないので、この上限なら正当な名前はすべてそのまま保たれる。
 * 表示用に短くするのは UI 側だけ。
 */
const CHANNEL_EVENT_MAX_NAME = 255;
const CHANNEL_EVENT_MAX_FILE_BYTES = 1024 * 1024;
/**
 * Read bounds. The journal is a diagnostic tail, not an archive: a request
 * reads at most this many bytes per file and this many in total, in awaited
 * chunks, so one page poll cannot stall the daemon that also serves sessions.
 * Anything the bounds clip is reported through `truncated`.
 *
 * 日本語
 * 読み出しの上限。ジャーナルは診断用の末尾ログでありアーカイブではない: 1 回のリクエストで読むのは
 * ファイルあたり最大この バイト数、合計でも最大この バイト数で、await するチャンク単位で読む。これにより
 * 画面の 1 回のポーリングが、セッションも処理しているデーモンを止めてしまうことがない。
 * 上限で切り捨てた分は `truncated` で報告する。
 */
const CHANNEL_EVENT_READ_TAIL_BYTES = 256 * 1024;
const CHANNEL_EVENT_READ_BUDGET_BYTES = 4 * 1024 * 1024;
const CHANNEL_EVENT_READ_CHUNK_BYTES = 64 * 1024;
const CHANNEL_EVENT_MAX_FILES = 32;
/**
 * Filtering needs every line parsed, but retaining every parsed record would
 * hold a whole workspace's journals in memory on a page that re-polls every
 * 5 s. Past this multiple of `limit` the accumulator is trimmed to the newest
 * `limit`, which bounds retention without changing the answer.
 *
 * 日本語
 * フィルタリングにはすべての行のパースが必要だが、パースしたレコードを全部保持すると、5 秒ごとに再ポーリングする
 * 画面のためにワークスペース全体のジャーナルをメモリに抱えることになる。`limit` のこの倍数を超えたら蓄積を
 * 最新 `limit` 件まで削る。これで結果を変えずに保持量を抑えられる。
 */
const CHANNEL_EVENT_READ_TRIM_FACTOR = 4;
const EVENT_FILE_SUFFIX = 'channel-events.jsonl';

// 【補足】`Record<K, V>` はキー K・値 V の辞書型（Java の Map<String, Object> に近いが、値は 3 種類に限定）。
export type ChannelEventDetail = Record<string, string | number | boolean>;

export interface ChannelEventRecord {
  at: string;
  channel: string;
  type: ChannelEventType;
  outcome: string;
  reason?: string;
  triggerKind?: string;
  repository?: string;
  thread?: string;
  number?: number;
  actor?: string;
  sessionId?: string;
  /**
   * Workspace owning `sessionId`, when the writer knows it. Bound-session
   * delivery can target a session in another workspace, and a client needs
   * the owner to open it; absent on records written before this field
   * existed, where clients fall back to the journal's own workspace.
   *
   * 日本語
   * 書き込み側が分かっている場合の、`sessionId` を所有するワークスペース。bound session への配信は別の
   * ワークスペースのセッションを対象にすることがあり、クライアントがそのセッションを開くには所有者が必要。
   * このフィールドができる前に書かれたレコードには無く、その場合クライアントはジャーナル自身のワークスペースを使う。
   */
  sessionWorkspaceCwd?: string;
  messageId?: string;
  durationMs?: number;
  error?: string;
  detail?: ChannelEventDetail;
}

// 【補足】書き込み用の入力型。`Omit<T, K>` で at/channel を除き、at だけ任意で付け直している
// （channel は appendChannelEvent の引数から、at は省略時に現在時刻が入る）。
export type ChannelEventInput = Omit<ChannelEventRecord, 'at' | 'channel'> & {
  at?: string;
};

export interface ChannelEventQuery {
  /** Workspace-scope directories already resolved by the caller. （呼び出し側で解決済みのワークスペーススコープディレクトリ） */
  scopeDirs: readonly string[];
  channels?: readonly string[];
  types?: readonly ChannelEventType[];
  since?: number;
  limit?: number;
}

export interface ChannelEventQueryResult {
  events: ChannelEventRecord[];
  /**
   * True when older events are missing: the record limit was reached, a
   * journal was left out by the file cap or the byte budget, or a journal was
   * taller than the tail window.
   *
   * 日本語
   * 古いイベントが欠けている場合に true: 件数上限に達した、ファイル数上限やバイト予算でジャーナルが除外された、
   * またはジャーナルが末尾読み取り窓より大きかった。
   */
  truncated: boolean;
}

// 【補足】以下 3 つは信頼できない値を正規化するヘルパー。text は文字列のみ受け付けてログ用にサニタイズ
// （制御文字除去・長さ制限）し、空なら undefined。finiteNumber は有限数のみ。normalizeDetail は
// プリミティブ値だけを最大 12 キーまで残す。
function text(
  value: unknown,
  maxLen = CHANNEL_EVENT_MAX_TEXT,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sanitized = sanitizeLogText(value, maxLen);
  return sanitized.length > 0 ? sanitized : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeDetail(value: unknown): ChannelEventDetail | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const detail: ChannelEventDetail = {};
  for (const [key, entry] of Object.entries(value)) {
    const name = text(key, 64);
    if (!name) continue;
    if (typeof entry === 'string') {
      detail[name] = sanitizeLogText(entry, CHANNEL_EVENT_MAX_TEXT);
    } else if (typeof entry === 'number' && Number.isFinite(entry)) {
      detail[name] = entry;
    } else if (typeof entry === 'boolean') {
      detail[name] = entry;
    } else {
      continue;
    }
    if (Object.keys(detail).length >= CHANNEL_EVENT_MAX_DETAIL_KEYS) break;
  }
  return Object.keys(detail).length > 0 ? detail : undefined;
}

/**
 * Rebuilds a record from untrusted input (a journal line, or an event handed to
 * `appendChannelEvent`). Returns undefined when the required fields are missing
 * or invalid, so a corrupt line can never surface as a half-rendered row.
 *
 * 日本語
 * 信頼できない入力（ジャーナルの 1 行、または `appendChannelEvent` に渡されたイベント）からレコードを
 * 組み立て直す。必須フィールド（at/channel/outcome/type）が欠けているか不正なら undefined を返すので、
 * 壊れた行が中途半端に描画された行として表に出ることはない。
 *
 * 【補足】書き込み時と読み出し時の両方でこの関数を通すことで、ファイル改ざんや旧形式の行があっても
 * 既知のフィールドだけを長さ制限付きで取り出す（ホワイトリスト方式）。
 */
export function normalizeChannelEventRecord(
  value: unknown,
): ChannelEventRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const at = text(raw['at'], 40);
  const channel = text(raw['channel'], CHANNEL_EVENT_MAX_NAME);
  const outcome = text(raw['outcome'], 64);
  const type = raw['type'];
  if (
    !at ||
    !channel ||
    !outcome ||
    !CHANNEL_EVENT_TYPES.includes(type as ChannelEventType)
  ) {
    return undefined;
  }
  const record: ChannelEventRecord = {
    at,
    channel,
    type: type as ChannelEventType,
    outcome,
  };
  const reason = text(raw['reason'], 80);
  if (reason) record.reason = reason;
  const triggerKind = text(raw['triggerKind'], 64);
  if (triggerKind) record.triggerKind = triggerKind;
  const repository = text(raw['repository'], 140);
  if (repository) record.repository = repository;
  const thread = text(raw['thread'], 80);
  if (thread) record.thread = thread;
  const number = finiteNumber(raw['number']);
  if (number !== undefined) record.number = number;
  const actor = text(raw['actor'], 100);
  if (actor) record.actor = actor;
  const sessionId = text(raw['sessionId'], 120);
  if (sessionId) record.sessionId = sessionId;
  const sessionWorkspaceCwd = text(raw['sessionWorkspaceCwd'], 1024);
  if (sessionWorkspaceCwd) record.sessionWorkspaceCwd = sessionWorkspaceCwd;
  const messageId = text(raw['messageId'], 120);
  if (messageId) record.messageId = messageId;
  const durationMs = finiteNumber(raw['durationMs']);
  if (durationMs !== undefined) record.durationMs = durationMs;
  const error = text(raw['error']);
  if (error) record.error = error;
  const detail = normalizeDetail(raw['detail']);
  if (detail) record.detail = detail;
  return record;
}

/**
 * Directory holding a Channel's workspace-scoped state files.
 *
 * 日本語
 * チャネルのワークスペース単位の状態ファイルを置くディレクトリ。
 */
export function channelEventScopeDir(cwd: string): string {
  return join(getGlobalQwenDir(), 'channels', getWorkspaceScopeDirName(cwd));
}

// 【補足】ファイル名の接頭辞。チャネル名の安全でない文字を `_` に置換し、さらに元の名前の SHA-256 先頭
// 16 桁を付ける。置換で別名が衝突（例: "a.b" と "a_b"）しても、ハッシュで区別できる。
function channelEventFilePrefix(channelName: string): string {
  const encodedName = channelName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 200);
  const nameHash = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 16);
  return `${encodedName}-${nameHash}-`;
}

export function channelEventFilePath(channelName: string, cwd: string): string {
  return join(
    channelEventScopeDir(cwd),
    `${channelEventFilePrefix(channelName)}${EVENT_FILE_SUFFIX}`,
  );
}

// 【補足】ファイルが 1 MiB 以上なら `<path>.1` にリネームして新しいファイルに切り替える（1 世代ローテーション）。
function rotateIfNeeded(path: string): void {
  let size: number;
  try {
    size = statSync(path).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (size < CHANNEL_EVENT_MAX_FILE_BYTES) return;
  const rotated = `${path}.1`;
  // Windows refuses to rename onto an existing file, so drop the previous
  // rotation first instead of relying on POSIX rename semantics.
  // Windows は既存ファイルへの上書きリネームを拒否するので、POSIX の rename の挙動に頼らず
  // 先に前回のローテーションファイルを削除する。
  try {
    unlinkSync(rotated);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  renameSync(path, rotated);
}

/**
 * Appends one event to a Channel's journal. A failure is reported once on
 * stderr and swallowed: diagnostics must never break message handling.
 *
 * 日本語
 * チャネルのジャーナルにイベントを 1 件追記する。失敗は stderr に 1 回報告して握りつぶす:
 * 診断機能がメッセージ処理を壊すことがあってはならない。
 *
 * 【補足】同期 API（appendFileSync 等）を使うのは、1 行追記が小さく、呼び出し元を async にせずに
 * 済ませるため【推測】。ディレクトリは 0o700、ファイルは 0o600 で作成し他ユーザーから読めないようにする。
 */
export function appendChannelEvent(
  channelName: string,
  cwd: string,
  input: ChannelEventInput,
): void {
  try {
    const record = normalizeChannelEventRecord({
      ...input,
      at: input.at ?? new Date().toISOString(),
      channel: channelName,
    });
    if (!record) return;
    const path = channelEventFilePath(channelName, cwd);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      chmodSync(dirname(path), 0o700);
    } catch {
      // A directory we do not own stays as created; the append below still
      // decides whether this Channel can write to it.
      // 自分が所有していないディレクトリは作成時のまま残す。このチャネルが書き込めるかどうかは
      // 後続の追記処理が決める。
    }
    rotateIfNeeded(path);
    appendFileSync(path, `${JSON.stringify(record)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
  } catch (err) {
    process.stderr.write(
      `[Channel:${sanitizeLogText(channelName, 80)}] channel event write failed: ${sanitizeLogText(
        err instanceof Error ? err.message : String(err),
        200,
      )}\n`,
    );
  }
}

// 【補足】ファイル末尾の最大 maxBytes バイトを読み、完全な行だけを返す。窓の途中から読み始めた場合、
// 最初の行は途中から始まる不完全な行なので捨てる。clipped は先頭部分を読み飛ばしたかどうか。
async function readTail(
  path: string,
  maxBytes: number,
): Promise<{ lines: string[]; bytes: number; clipped: boolean }> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch (err) {
    // A journal that has not been written yet is not a failure; anything else
    // (permissions, I/O) must not read as "this Channel did nothing".
    // まだ書かれていないジャーナルは失敗ではない。それ以外（権限、I/O エラー）を
    // 「このチャネルは何もしていない」と読み違えてはならないので再スローする。
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { lines: [], bytes: 0, clipped: false };
    }
    throw err;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    // A window starting mid-file usually lands inside a line, but it can land
    // exactly on a boundary. Read one leading byte to tell the two apart, so an
    // aligned window keeps every complete record instead of dropping one for
    // nothing. Folding that byte into the first chunk keeps the read to one
    // awaited call per chunk — the daemon serves other requests between them.
    // ファイル途中から始まる窓はたいてい行の途中に当たるが、ちょうど行境界に当たることもある。
    // 先頭に 1 バイト余分に読んで両者を区別し、境界に揃った窓では 1 件を無駄に捨てずに全レコードを残す。
    // その 1 バイトを最初のチャンクに含めることで、チャンクごとの await 呼び出しは 1 回のまま
    // （その合間にデーモンは他のリクエストを処理できる）。
    // 【補足】lead バイトが改行（0x0a）なら窓の先頭は行頭なので最初の行を残し、そうでなければ捨てる。
    const lead = start > 0 ? 1 : 0;
    const chunks: Buffer[] = [];
    let position = start - lead;
    let bytes = 0;
    while (position < size) {
      const length = Math.min(CHANNEL_EVENT_READ_CHUNK_BYTES, size - position);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
      position += bytesRead;
    }
    const window = Buffer.concat(chunks);
    const lines = window.subarray(lead).toString('utf-8').split('\n');
    if (lead === 1 && window[0] !== 0x0a) lines.shift();
    // The skipped head is clipped data too: a journal grows to 1 MiB before it
    // rotates, so a 256 KiB tail of a busy Channel omits its own older events.
    // 読み飛ばした先頭部分も切り捨てられたデータである: ジャーナルは 1 MiB まで伸びてからローテーションするので、
    // 忙しいチャネルの 256 KiB の末尾には自身の古いイベントが含まれない。
    return {
      lines: lines.filter((line) => line.length > 0),
      bytes: Math.max(0, bytes - lead),
      clipped: start > 0,
    };
  } finally {
    await handle.close();
  }
}

// 【補足】スコープディレクトリ内のジャーナルファイル（ローテーション済み `.1` を含む）を列挙し、
// 更新時刻の新しい順に最大 32 件返す。clipped はファイル数上限で除外が発生したか。
async function eventFiles(
  scopeDir: string,
  channels?: readonly string[],
): Promise<{ files: Array<{ path: string; size: number }>; clipped: boolean }> {
  let names: string[];
  try {
    names = await readdir(scopeDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { files: [], clipped: false };
    }
    throw err;
  }
  // Narrow to the requested identities before the read cap: otherwise busier
  // peers (rotated files count too) would make an explicitly asked for,
  // quieter Channel's retained history unreachable.
  // 読み出し上限を適用する前に、要求された識別名だけに絞り込む。そうしないと、より忙しい他チャネル
  // （ローテーション済みファイルも数に入る）のせいで、明示的に要求された静かなチャネルの保持履歴に
  // 届かなくなってしまう。
  const prefixes = channels?.map(channelEventFilePrefix);
  const candidates = names
    .filter((name) => {
      if (
        !name.endsWith(`-${EVENT_FILE_SUFFIX}`) &&
        !name.endsWith(`-${EVENT_FILE_SUFFIX}.1`)
      ) {
        return false;
      }
      return !prefixes || prefixes.some((prefix) => name.startsWith(prefix));
    })
    .map((name) => join(scopeDir, name));
  const stated = await Promise.all(
    candidates.map(async (file) => {
      try {
        const { mtimeMs, size } = await stat(file);
        return { file, at: mtimeMs, size };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    }),
  );
  // Freshest first, so both the file cap and the byte budget spend their
  // allowance on the journals an operator is most likely looking at.
  // 新しいもの順にすることで、ファイル数上限とバイト予算の両方を、運用者が最も見たいであろう
  // ジャーナルに優先的に使う。
  // 【補足】`(entry): entry is {...}` は型ガード（type predicate）。filter 後の配列から undefined を
  // 型レベルでも取り除くために使う。
  const files = stated
    .filter(
      (entry): entry is { file: string; at: number; size: number } =>
        entry !== undefined,
    )
    .sort((left, right) => right.at - left.at)
    .map((entry) => ({ path: entry.file, size: entry.size }));
  return {
    files: files.slice(0, CHANNEL_EVENT_MAX_FILES),
    clipped: files.length > CHANNEL_EVENT_MAX_FILES,
  };
}

// Journal lines carry ISO timestamps from different writers; order by the
// parsed instant so a record with an offset cannot jump the queue.
// ジャーナル行には書き手の異なる ISO タイムスタンプが入っている。パースした時刻で並べることで、
// タイムゾーンオフセット付きのレコードが（文字列比較で）順番を飛び越えることを防ぐ。
// 【補足】パースできない時刻は 0 として扱うので、日付付きレコードよりも前（古い側）に並ぶ。
function eventTime(record: ChannelEventRecord): number {
  const parsed = Date.parse(record.at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Reads the newest events across the given workspace scopes. Every candidate
 * path is a file found inside an already-resolved scope directory, so a query
 * value can never select a path.
 *
 * The read is asynchronous and chunked: this runs inside the daemon that also
 * serves sessions, so a synchronous multi-megabyte scan would stall every
 * other request for as long as it takes.
 *
 * 日本語
 * 指定されたワークスペーススコープ群から最新のイベントを読み出す。候補パスはすべて解決済みスコープ
 * ディレクトリの中で見つけたファイルなので、クエリの値でパスを選ばせることはできない（パストラバーサル対策）。
 *
 * 読み出しは非同期かつチャンク単位: これはセッションも処理するデーモン内で動くため、数 MB の同期スキャンを
 * すると、その間ほかのすべてのリクエストが止まってしまう。
 *
 * 【補足】処理手順:
 *   1. limit を 1〜500 に丸める（既定 100）。channels/types が指定されていれば Set にして高速判定。
 *   2. スコープごとに eventFiles() で候補ファイルを取り、各ファイルの末尾窓を readTail() で読む。
 *      合計バイト予算（4 MiB）に収まらないファイルに当たったらそこで打ち切る。
 *   3. 各行を JSON.parse → normalizeChannelEventRecord で検証し、channel/type/since でフィルタ。
 *   4. 蓄積が limit×4 を超えたら時刻順に並べて最新 limit 件に削る。
 *   5. 最後に時刻昇順で並べ、最新 limit 件と truncated フラグを返す。
 */
export async function readChannelEvents(
  query: ChannelEventQuery,
): Promise<ChannelEventQueryResult> {
  const limit = Math.max(
    1,
    Math.min(CHANNEL_EVENT_MAX_READ, Math.floor(query.limit ?? 100)),
  );
  const channels = query.channels?.length ? new Set(query.channels) : undefined;
  const types = query.types?.length
    ? new Set<ChannelEventType>(query.types)
    : undefined;
  const events: ChannelEventRecord[] = [];
  let budget = CHANNEL_EVENT_READ_BUDGET_BYTES;
  let clipped = false;
  let overLimit = false;

  for (const scopeDir of query.scopeDirs) {
    const candidates = await eventFiles(scopeDir, query.channels);
    clipped = clipped || candidates.clipped;
    for (const file of candidates.files) {
      // Reserve what this journal actually needs, not a full window: a small
      // journal must still be read when the remainder is under one window but
      // comfortably over its size. Stopping only when a whole journal cannot
      // fit keeps the flag's meaning ("whole journals were left out") exact.
      // 窓 1 つ分まるごとではなく、このジャーナルが実際に必要とする分だけを予約する: 残り予算が
      // 窓 1 つ分に満たなくても、このジャーナルのサイズを十分上回るなら小さなジャーナルは読むべき。
      // ジャーナル全体が収まらないときだけ止めることで、フラグの意味（「ジャーナルが丸ごと除外された」）を正確に保つ。
      const window = Math.min(CHANNEL_EVENT_READ_TAIL_BYTES, file.size);
      if (budget < window) {
        clipped = true;
        break;
      }
      const tail = await readTail(file.path, window);
      budget -= tail.bytes;
      clipped = clipped || tail.clipped;
      for (const line of tail.lines) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const record = normalizeChannelEventRecord(parsed);
        if (!record) continue;
        if (channels && !channels.has(record.channel)) continue;
        if (types && !types.has(record.type)) continue;
        if (query.since !== undefined) {
          // A record whose instant cannot be parsed has no known time, so it
          // cannot satisfy a time bound. An unfiltered read still returns it
          // (the page renders the raw string) ahead of every dated record.
          // 時刻をパースできないレコードは時刻が不明なので、時刻条件を満たしようがない。時刻条件のない
          // 読み出しでは返す（画面は生の文字列を表示する）が、日付付きのどのレコードよりも前に並ぶ。
          const at = Date.parse(record.at);
          if (!Number.isFinite(at) || at < query.since) continue;
        }
        events.push(record);
      }
      if (events.length > limit * CHANNEL_EVENT_READ_TRIM_FACTOR) {
        // Dropping the oldest here cannot change the answer: every later
        // record sorts after an equal instant, so a dropped record can never
        // re-enter the newest `limit`. The sort is stable, which is what makes
        // that hold for records sharing a timestamp.
        // ここで最古分を捨てても結果は変わらない: 後から来るレコードは同じ時刻のものより後ろに並ぶので、
        // 捨てたレコードが最新 `limit` 件に再び入ることはない。同じタイムスタンプのレコードについて
        // これが成り立つのは、ソートが安定ソート（stable sort）だから。
        events.sort((left, right) => eventTime(left) - eventTime(right));
        events.splice(0, events.length - limit);
        overLimit = true;
      }
    }
  }

  events.sort((left, right) => eventTime(left) - eventTime(right));
  if (overLimit || events.length > limit) {
    return { events: events.slice(-limit), truncated: true };
  }
  return { events, truncated: clipped };
}
