import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

// 【補足】このファイルの役割: グループチャットで「ボット宛てではない（メンションされていない）」発言を
// 一時的に保存しておき、次にボットが呼ばれたときに直前の会話の流れとしてプロンプトに添えるための
// 永続ストア。キー（グループ/スレッド単位）ごとに直近 N 件だけを保持する。
// 呼び出し元: packages/channels/base/src/ChannelBase.ts
//   - recordPendingGroupHistory() → record()（未メンション発言を記録）
//   - drainPendingGroupHistory() → drain()（プロンプトに取り込んで消費）
//   - peekPendingGroupHistory() → peek()、forgetPendingGroupHistory() → forget()、再送時の recordFront()
// 保存形式: JSON Lines の追記ログ（イベントソーシング風）。'message' レコードで追加、'clear' レコードで
// キーを消去し、読み込み時に先頭から再生して現在状態を復元する。レコードが増えたら compact() で
// 現在状態だけを書き直す。既定パスは ~/.qwen/channels/<チャネル名>-group-history.jsonl。
// 【補足】メモリ上にキャッシュを持たず、操作のたびにファイルを読み直す（複数プロセスやクラッシュ後でも
// ファイルが唯一の正本になる設計【推測】）。I/O は同期 API。

export interface GroupHistoryEntry {
  senderId: string;
  senderName: string;
  text: string;
  messageId?: string;
  timestamp: number;
}

export interface GroupHistoryStoreOptions {
  maxKeys?: number;
  compactAfterRecords?: number;
}

// 【補足】ファイルに 1 行ずつ書かれるレコードの型。`type` で判別するユニオン型。
// limit は記録時点の保持上限で、再生時にこの件数を超えた古いエントリを捨てるのに使う。
interface MessageRecord {
  type: 'message';
  key: string;
  limit: number;
  entry: GroupHistoryEntry;
  recordedAt: number;
}

interface ClearRecord {
  type: 'clear';
  key: string;
  recordedAt: number;
}

type GroupHistoryRecord = MessageRecord | ClearRecord;

// 【補足】保持するキー（グループ）数の上限と、何レコード溜まったら圧縮（compaction）するかの閾値。
const DEFAULT_MAX_KEYS = 1000;
const DEFAULT_COMPACT_AFTER_RECORDS = 1000;

// 【補足】ファイルを再生して得た現在状態。recordCount と hadInvalidRecords は圧縮が必要かの判断に使う。
interface LoadedState {
  entries: Map<string, GroupHistoryEntry[]>;
  limits: Map<string, number>;
  recordCount: number;
  hadInvalidRecords: boolean;
}

interface ReadRecordsResult {
  records: GroupHistoryRecord[];
  hadInvalidRecords: boolean;
}

// 【補足】`constructor(private readonly filePath: string, ...)` はパラメータプロパティ構文で、
// 引数宣言と同時に private な読み取り専用フィールドを定義する。
export class GroupHistoryStore {
  private maxKeys: number;
  private compactAfterRecords: number;

  constructor(
    private readonly filePath: string,
    options: GroupHistoryStoreOptions = {},
  ) {
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
    this.compactAfterRecords =
      options.compactAfterRecords ?? DEFAULT_COMPACT_AFTER_RECORDS;
  }

  // 【補足】エントリを 1 件末尾に追加する。手順:
  //   1. limit が 0 以下なら何もしない（履歴機能が無効）。
  //   2. ファイルから現在状態を読み込み、同じ messageId が既にあれば重複として無視（再配信対策）。
  //   3. 末尾に追加して limit 件に切り詰め、Map から一度消して入れ直すことで「最近使ったキー」を
  //      Map の末尾に移す（Map は挿入順を保持するので、先頭が最も古いキー = LRU 的な追い出し対象）。
  //   4. キー数上限を超えたら古いキーを追い出し、'message' レコードを追記する。
  //   5. 追い出しが起きた／不正行があった／レコード数が閾値に達した場合はファイル全体を圧縮し直す
  //      （追記ログには追い出しが記録されないため、圧縮しないと次回読み込みで状態がずれる）。
  record(key: string, entry: GroupHistoryEntry, limit: number): void {
    const normalizedLimit = normalizeLimit(limit);
    if (normalizedLimit <= 0) {
      return;
    }

    const loaded = this.loadState();
    const state = loaded.entries;
    const limits = loaded.limits;
    const current = state.get(key) ?? [];
    if (
      entry.messageId !== undefined &&
      current.some((item) => item.messageId === entry.messageId)
    ) {
      return;
    }
    current.push(entry);
    if (current.length > normalizedLimit) {
      current.splice(0, current.length - normalizedLimit);
    }
    state.delete(key);
    state.set(key, current);
    limits.set(key, normalizedLimit);
    const evicted = evictOldKeys(state, this.maxKeys, limits);

    this.append({
      type: 'message',
      key,
      limit: normalizedLimit,
      entry,
      recordedAt: Date.now(),
    });

    if (
      evicted ||
      loaded.hadInvalidRecords ||
      loaded.recordCount + 1 >= this.compactAfterRecords
    ) {
      this.compact(state, limits);
    }
  }

  /**
   * Insert entries ahead of whatever the key holds now. Used to hand a message
   * that is replayed after its backfill was already consumed the entries it
   * carried, without disturbing messages recorded since the acceptance.
   *
   * 日本語
   * キーが現在保持している内容の前に（古い側に）エントリを挿入する。バックフィル（溜まっていた履歴）を
   * 既に消費した後でメッセージが再処理されるとき、そのメッセージが持っていたエントリを渡し直すために使う。
   * 受け付け以降に記録されたメッセージはそのまま保つ。
   *
   * 【補足】既に存在する messageId は除外し、結合後に limit を超えた分は古い側（= 先頭）から捨てる。
   * 挿入位置が先頭なので追記ログでは表現できず、常に compact() でファイル全体を書き直す。
   */
  recordFront(key: string, entries: GroupHistoryEntry[], limit: number): void {
    const normalizedLimit = normalizeLimit(limit);
    if (normalizedLimit <= 0 || entries.length === 0) {
      return;
    }

    const loaded = this.loadState();
    const current = loaded.entries.get(key) ?? [];
    const known = new Set(
      current
        .map((entry) => entry.messageId)
        .filter((id): id is string => id !== undefined),
    );
    const restored = entries.filter(
      (entry) => entry.messageId === undefined || !known.has(entry.messageId),
    );
    if (restored.length === 0) {
      return;
    }
    const merged = [...restored, ...current];
    if (merged.length > normalizedLimit) {
      merged.splice(0, merged.length - normalizedLimit);
    }
    loaded.entries.delete(key);
    loaded.entries.set(key, merged);
    loaded.limits.set(key, normalizedLimit);
    this.compact(loaded.entries, loaded.limits);
  }

  // 【補足】キーの直近 limit 件を返し、そのキーの履歴を消去する（取り出して消費）。消去は 'clear' レコードの追記で表す。
  drain(key: string, limit: number): GroupHistoryEntry[] {
    const normalizedLimit = normalizeLimit(limit);
    const loaded = this.loadState();
    const state = loaded.entries;
    const entries =
      normalizedLimit > 0 ? (state.get(key) ?? []).slice(-normalizedLimit) : [];

    if (state.has(key)) {
      state.delete(key);
      loaded.limits.delete(key);
      this.append({ type: 'clear', key, recordedAt: Date.now() });
    }

    return entries;
  }

  /**
   * Read the same slice `drain` would return without consuming it. Used when
   * composing a prompt that may still be refused: the caller drains only once
   * the text is actually delivered.
   *
   * 日本語
   * `drain` が返すのと同じ部分を、消費せずに読み取る。まだ拒否される可能性があるプロンプトを組み立てる
   * ときに使う: 呼び出し側は、テキストが実際に配信されてから初めて drain する。
   */
  peek(key: string, limit: number): GroupHistoryEntry[] {
    const normalizedLimit = normalizeLimit(limit);
    if (normalizedLimit <= 0) {
      return [];
    }
    const entries = this.loadState().entries.get(key) ?? [];
    return entries.slice(-normalizedLimit);
  }

  // 【補足】特定の messageId のエントリだけを削除する（例: 元メッセージが撤回・処理済みになった場合）。
  // 途中要素の削除は追記ログで表現できないので compact() で書き直す。
  forget(key: string, messageId: string): void {
    const loaded = this.loadState();
    const current = loaded.entries.get(key);
    if (!current) return;
    const remaining = current.filter((entry) => entry.messageId !== messageId);
    if (remaining.length === current.length) return;

    if (remaining.length === 0) {
      loaded.entries.delete(key);
      loaded.limits.delete(key);
    } else {
      loaded.entries.set(key, remaining);
    }
    this.compact(loaded.entries, loaded.limits);
  }

  clear(key: string): void {
    const loaded = this.loadState();
    const state = loaded.entries;
    if (!state.has(key)) {
      return;
    }

    state.delete(key);
    loaded.limits.delete(key);
    this.append({ type: 'clear', key, recordedAt: Date.now() });
    this.compact(state, loaded.limits);
  }

  // 【補足】全キーを消去する。clear レコードを追記した後で空状態に圧縮する（結果的にファイルは空になる）。
  clearAll(): void {
    const loaded = this.loadState();
    if (loaded.entries.size === 0) {
      return;
    }

    const recordedAt = Date.now();
    for (const key of loaded.entries.keys()) {
      this.append({ type: 'clear', key, recordedAt });
    }
    this.compact(new Map(), new Map());
  }

  // 【補足】key 指定時はそのキーのエントリ数、省略時は保持しているキー数を返す。
  size(key?: string): number {
    const state = this.loadState().entries;
    if (key !== undefined) {
      return state.get(key)?.length ?? 0;
    }
    return state.size;
  }

  // 【補足】ファイルの全レコードを先頭から再生して現在状態を組み立てる（イベントソーシングのリプレイ）。
  // record() と同じ規則（重複除外、limit 切り詰め、LRU 順の更新、キー数上限）を適用する。
  private loadState(): LoadedState {
    const state = new Map<string, GroupHistoryEntry[]>();
    const limits = new Map<string, number>();
    const read = this.readRecords();

    for (const record of read.records) {
      if (record.type === 'clear') {
        state.delete(record.key);
        limits.delete(record.key);
        continue;
      }

      const current = state.get(record.key) ?? [];
      if (
        record.entry.messageId !== undefined &&
        current.some((item) => item.messageId === record.entry.messageId)
      ) {
        continue;
      }
      current.push(record.entry);
      if (current.length > record.limit) {
        current.splice(0, current.length - record.limit);
      }
      state.delete(record.key);
      state.set(record.key, current);
      limits.set(record.key, record.limit);
      evictOldKeys(state, this.maxKeys, limits);
    }

    return {
      entries: state,
      limits,
      recordCount: read.records.length,
      hadInvalidRecords: read.hadInvalidRecords,
    };
  }

  // 【補足】ファイルを行単位で JSON パースし、型ガードで形式を検証する。壊れた行は捨てて
  // hadInvalidRecords を立て、次の record() で圧縮させる。
  private readRecords(): ReadRecordsResult {
    if (!existsSync(this.filePath)) {
      return { records: [], hadInvalidRecords: false };
    }

    let data: string;
    try {
      data = readFileSync(this.filePath, 'utf-8');
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return { records: [], hadInvalidRecords: false };
      }
      throw err;
    }

    const records: GroupHistoryRecord[] = [];
    let hadInvalidRecords = false;
    for (const line of data.split('\n')) {
      if (line.trim().length === 0) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isGroupHistoryRecord(parsed)) {
          records.push(parsed);
        } else {
          hadInvalidRecords = true;
        }
      } catch {
        // Ignore corrupt lines. The next compaction will rewrite valid state.
        // 壊れた行は無視する。次の圧縮で有効な状態だけが書き直される。
        hadInvalidRecords = true;
      }
    }
    return { records, hadInvalidRecords };
  }

  // 【補足】1 レコードを追記する。会話内容を含むため、ディレクトリは 0o700、ファイルは 0o600（所有者のみ）にする。
  private append(record: GroupHistoryRecord): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodPrivate(dir, 0o700);
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    chmodPrivate(this.filePath, 0o600);
  }

  // 【補足】現在状態だけを 'message' レコードとして一時ファイルに書き出し、rename でアトミックに置き換える。
  // 書き込み途中でクラッシュしても元ファイルが壊れないようにするための定番手法（書き込み→リネーム）。
  private compact(
    state: Map<string, GroupHistoryEntry[]>,
    limits: Map<string, number>,
  ): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodPrivate(dir, 0o700);
    const records: MessageRecord[] = [];
    const recordedAt = Date.now();
    for (const [key, entries] of state) {
      for (const entry of entries) {
        records.push({
          type: 'message',
          key,
          limit: limits.get(key) ?? entries.length,
          entry,
          recordedAt,
        });
      }
    }
    const data =
      records.length > 0
        ? `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
        : '';
    const tempPath = join(
      dir,
      `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`,
    );
    writeFileSync(tempPath, data, { encoding: 'utf-8', mode: 0o600 });
    chmodPrivate(tempPath, 0o600);
    renameSync(tempPath, this.filePath);
    chmodPrivate(this.filePath, 0o600);
  }
}

// 【補足】NaN/Infinity/0 以下は 0（無効）、それ以外は小数を切り捨てた整数にする。
function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) {
    return 0;
  }
  return Math.floor(limit);
}

// 【補足】キー数が maxKeys を超える間、Map の先頭（最も長く更新されていないキー）を削除する。
// 1 件でも削除したら true を返し、呼び出し側が圧縮の要否を判断する。
function evictOldKeys(
  state: Map<string, GroupHistoryEntry[]>,
  maxKeys: number,
  limits?: Map<string, number>,
): boolean {
  let evicted = false;
  while (state.size > maxKeys) {
    const oldest = state.keys().next().value as string | undefined;
    if (oldest === undefined) {
      return evicted;
    }
    state.delete(oldest);
    limits?.delete(oldest);
    evicted = true;
  }
  return evicted;
}

// 【補足】`value is T` を返す関数は型ガード（type predicate）。true を返した後は value が T として扱われる。
// ファイル（信頼できない入力）から読んだ JSON の実行時検証に使う。
function isGroupHistoryRecord(value: unknown): value is GroupHistoryRecord {
  if (!isRecord(value)) {
    return false;
  }
  if (value['type'] === 'clear') {
    return typeof value['key'] === 'string';
  }
  if (value['type'] !== 'message') {
    return false;
  }
  return (
    typeof value['key'] === 'string' &&
    typeof value['limit'] === 'number' &&
    isGroupHistoryEntry(value['entry'])
  );
}

function isGroupHistoryEntry(value: unknown): value is GroupHistoryEntry {
  return (
    isRecord(value) &&
    typeof value['senderId'] === 'string' &&
    typeof value['senderName'] === 'string' &&
    typeof value['text'] === 'string' &&
    typeof value['timestamp'] === 'number'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    err instanceof Error &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === code
  );
}

function chmodPrivate(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Best effort: some filesystems/platforms do not support POSIX modes.
    // ベストエフォート: POSIX のパーミッションをサポートしないファイルシステム/プラットフォームもある。
  }
}
