/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Proactive の知覚モニター（realtime-monitor.ts）が Realtime API に送った
// 映像フレーム・音声・セッション設定と、モデルの応答を、デバッグ用にディスクへ保存する仕組み。
// - MonitorDebugStore: 保存先ルート（OS の一時ディレクトリ/qwen-live-monitor-debug）を管理し、
//   モニターごとの記録係（MonitorDebugRecorder）を作る。最新 10 モニター分だけ残して古いものは削除する。
// - MonitorDebugRecorder: 1 モニター分の送信イベントを受け取り、commit ごとに requests/000001/ のような
//   ディレクトリへ request.json・画像（.jpg）・input.wav・response.json を書き出す。
// 生成元: packages/qwen-live/src/daemon.ts の start()（デバッグログ有効時のみ new MonitorDebugStore）。
// 利用元: realtime-monitor.ts（create() / sent() / beginTransport() / result() / close()）。
// 方針: デバッグ機能なので、失敗しても通話本体を絶対に止めない（例外は握りつぶしてログ・無効化するだけ）。
// また、API キーなどの秘密情報は clean() で除去し、ディレクトリは他ユーザーが読めない権限（0700）に限定する。

import { randomUUID, createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, resolve } from 'node:path';

// 【補足】既定の保存先ルート（例: /tmp/qwen-live-monitor-debug）。
export const MONITOR_DEBUG_ROOT = join(tmpdir(), 'qwen-live-monitor-debug');
// 【補足】monitor.json / request.json に書く形式識別子。prune() はこれが一致するディレクトリだけを
// 「自分が作ったもの」とみなして削除対象にする。
const FORMAT = 'qwen-live-monitor-debug-v1';
// 【補足】モニターディレクトリ名の形式: monitor-<作成時刻ミリ秒>-<UUID>。
const DIRECTORY = /^monitor-\d+-[a-f0-9-]{36}$/u;
// 【補足】未書き込みのメディア＋書き込み待ちキューの合計上限（32 MiB）。超えたら記録を諦めて無効化し、
// メモリを使い果たすのを防ぐ。
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
// 【補足】ログ出力関数の型と、送信済みでまだ commit されていないメディア 1 件の型。
type Log = (event: string, details: Record<string, unknown>) => void;
type Media = {
  type: 'input_image_buffer.append' | 'input_audio_buffer.append';
  bytes: Buffer;
  eventId?: string;
  sentAt: number;
};

// 【補足】記録対象モニターの識別情報（monitor.json と各 request.json に埋め込まれる）。
export interface MonitorDebugInfo {
  taskId: string;
  taskGeneration: number;
  model: string;
  modalities: readonly string[];
}

// 【補足】path が「自分専用の安全なディレクトリ」かを検査し、そうでなければ 'unsafe_directory' 例外を投げる。
// 条件: ディレクトリであり、シンボリックリンクでなく、（Windows 以外では）グループ/その他に権限がなく
// （mode & 0o077 が 0）、所有者が自分。共有の一時ディレクトリで他ユーザーがリンクを仕込む攻撃
// （symlink 攻撃）を防ぐため、書き込みの直前に毎回呼ばれる。lstat はリンクを辿らずにリンク自体を調べる。
async function privateDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' &&
      ((stat.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' &&
          stat.uid !== process.getuid())))
  )
    throw new Error('unsafe_directory');
}

// 【補足】JSON をアトミックに書き込む。一時ファイル（flag 'wx' = 既存なら失敗、権限 0600）に書いてから
// rename で置き換えるので、読み手が書きかけのファイルを見ることがない。finally で一時ファイルを掃除する
// （rename 成功後は存在しないので unlink は失敗するが、catch で無視する）。
async function json(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

// 【補足】PCM 音声チャンクを連結し、44 バイトの WAV ヘッダーを付けて再生可能な .wav にする。
// 形式は固定: PCM（形式コード 1）、モノラル 1ch、16kHz、16bit（1 秒あたり 32,000 バイト、ブロック長 2）。
// writeUInt32LE などはリトルエンディアンで指定オフセットに書く Node.js の Buffer API。
function wav(chunks: Buffer[]): Buffer {
  const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + bytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(bytes, 40);
  return Buffer.concat([header, ...chunks]);
}

// 【補足】デバッグ保存のルート管理クラス。daemon.ts が 1 つ作り、live-session 経由で各モニターに渡す。
// tail は「直前の非同期処理」を表す Promise。新しい処理を tail.then(...) でつなぐことで、
// ディスク操作を 1 本の直列キューのように順番に実行する（Java のシングルスレッド Executor に近い使い方）。
export class MonitorDebugStore {
  readonly root: string;
  private ready = false;
  private lastCreatedAt = 0;
  private tail = Promise.resolve();
  private readonly recorders = new Set<MonitorDebugRecorder>();

  constructor(
    private readonly log: Log,
    root = MONITOR_DEBUG_ROOT,
  ) {
    this.root = resolve(root);
  }

  // 【補足】ルートを作成（既存なら可）して安全性を検査し、古い記録を整理する。成功すれば true。
  // 失敗しても例外は投げず false を返し、daemon.ts はデバッグ保存なしで動作を続ける。
  async initialize(): Promise<boolean> {
    try {
      await mkdir(this.root, { mode: 0o700 }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        },
      );
      await privateDirectory(this.root);
      this.ready = true;
      await this.prune();
      this.emit('proactive.monitor_debug_ready', {
        directory: this.root,
        retainedMonitors: 10,
      });
      return true;
    } catch {
      this.ready = false;
      this.emit('proactive.monitor_debug_failed', {
        directory: this.root,
        reason: 'initialization_failed',
      });
      return false;
    }
  }

  // 【補足】1 モニター分の記録係を作る。初期化前や、映像（vision）を使わないモニターなら undefined（記録しない）。
  // 手順:
  // 1. 作成時刻を前回より必ず大きくして（同一ミリ秒でも一意・単調増加）ディレクトリ名を決める。
  // 2. 記録係を作り、閉じられたら recorders から外すコールバック（release）を渡す。
  // 3. ディレクトリ作成・monitor.json 書き込み・requests/ 作成・prune を tail につないで直列実行する。
  // 4. その完了 Promise を recorder.prepare() に渡し、記録係側の書き込みはその完了後に始まるようにする。
  // ディスク操作の完了を待たずに recorder を同期的に返すので、呼び出し側（realtime-monitor.ts）は待たされない。
  create(
    info: MonitorDebugInfo,
    apiKey?: string,
  ): MonitorDebugRecorder | undefined {
    if (!this.ready || !info.modalities.includes('vision')) return undefined;
    const createdAt = Math.max(Date.now(), this.lastCreatedAt + 1);
    this.lastCreatedAt = createdAt;
    const directory = join(this.root, `monitor-${createdAt}-${randomUUID()}`);
    const recorder = new MonitorDebugRecorder(
      directory,
      info,
      apiKey,
      (event, details) => this.emit(event, details),
      () => this.recorders.delete(recorder),
    );
    this.recorders.add(recorder);
    const start = this.tail.then(async () => {
      await privateDirectory(this.root);
      await mkdir(directory, { mode: 0o700 });
      await json(join(directory, 'monitor.json'), {
        format: FORMAT,
        createdAt,
        ...recorder.clean(info),
      });
      await mkdir(join(directory, 'requests'), { mode: 0o700 });
      await this.prune();
    });
    this.tail = start.catch(() => undefined);
    recorder.prepare(start);
    return recorder;
  }

  // 【補足】保留中の書き込みをすべて待つ。daemon.ts の終了処理から呼ばれる。
  async flush(): Promise<void> {
    await this.tail;
    await Promise.all([...this.recorders].map((recorder) => recorder.flush()));
  }

  private emit(event: string, details: Record<string, unknown>): void {
    try {
      this.log(event, details);
    } catch {
      /* Debugging must not break a call. */
      // （デバッグ機能が通話を壊してはならない）
    }
  }

  // 【補足】古いモニター記録を削除し、最新 10 件だけ残す。
  // 1. ルート直下で名前が DIRECTORY に一致し、安全で、monitor.json（16KB 以下の通常ファイル）の format と
  //    createdAt がディレクトリ名と整合するものだけを「自分の記録」として集める。
  // 2. 新しい順に並べ、lastCreatedAt を既存の最大値以上に更新する（再起動後も名前が単調増加するように）。
  // 3. 11 件目以降を削除。まだ書き込み中の記録係がそのディレクトリを使っていれば evict() で無効化する。
  // 他人のデータや形式の分からないデータは決して消さない、という安全側の設計。
  private async prune(): Promise<void> {
    await privateDirectory(this.root);
    const owned: Array<{ directory: string; createdAt: number }> = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !DIRECTORY.test(entry.name)) continue;
      const directory = join(this.root, entry.name);
      try {
        await privateDirectory(directory);
        const markerPath = join(directory, 'monitor.json');
        const stat = await lstat(markerPath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384)
          continue;
        const marker: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
        if (
          !marker ||
          typeof marker !== 'object' ||
          !('format' in marker) ||
          marker.format !== FORMAT ||
          !('createdAt' in marker) ||
          typeof marker.createdAt !== 'number' ||
          !Number.isSafeInteger(marker.createdAt) ||
          !entry.name.startsWith(`monitor-${marker.createdAt}-`)
        )
          continue;
        owned.push({ directory, createdAt: marker.createdAt });
      } catch {
        /* Do not remove unrecognized temporary data. */
        // （認識できない一時データは削除しない）
      }
    }
    owned.sort(
      (a, b) =>
        b.createdAt - a.createdAt || b.directory.localeCompare(a.directory),
    );
    this.lastCreatedAt = Math.max(this.lastCreatedAt, owned[0]?.createdAt ?? 0);
    for (const entry of owned.slice(10)) {
      for (const recorder of this.recorders)
        if (recorder.directory === entry.directory) recorder.evict();
      await privateDirectory(entry.directory);
      await rm(entry.directory, { recursive: true, force: true });
      this.emit('proactive.monitor_debug_pruned', {
        directory: entry.directory,
      });
    }
  }
}

// 【補足】1 モニター分の記録係。realtime-monitor.ts が送信イベントを sent() で渡し、応答を result() で渡す。
// 主な状態:
// - pending / pendingBytes: append されたがまだ commit されていない画像・音声
// - queuedBytes: 書き込みキューに積まれてまだ完了していないバイト数
// - sequence: リクエスト番号（ディレクトリ名 000001…）、transport: 接続世代（再接続ごとに増える）
// - session: session.update / conversation.item.create など、モデルの文脈になったイベント
// - activeRequest: 直近の commit に対応する、応答待ちのリクエスト
// - disabled: 失敗や上限超過で記録を止めた状態（以降は何もしない）
export class MonitorDebugRecorder {
  private tail = Promise.resolve();
  private disabled = false;
  private disabledReason?: string;
  private closed = false;
  private pending: Media[] = [];
  private pendingBytes = 0;
  private queuedBytes = 0;
  private sequence = 0;
  private transport = 0;
  private session: Array<Record<string, unknown>> = [];
  private previousRequest?: string;
  private activeRequest?: {
    directory: string;
    record: Record<string, unknown>;
    events: Array<Record<string, unknown>>;
    completed: boolean;
  };

  constructor(
    readonly directory: string,
    private readonly info: MonitorDebugInfo,
    private readonly apiKey: string | undefined,
    private readonly log: Log,
    private readonly release: () => void,
  ) {}

  // 【補足】秘密情報を除去したディープコピーを返す。JSON.stringify の replacer 関数で、
  // authorization / apiKey / headers というキーを丸ごと落とし、文字列中に API キーが含まれていれば
  // [redacted] に置き換える。<T> はジェネリクス（Java と同様）で、戻り値も同じ型として扱う。
  clean<T>(value: T): T {
    return JSON.parse(
      JSON.stringify(value, (key, item: unknown) => {
        if (/^(authorization|apiKey|headers)$/iu.test(key)) return undefined;
        return typeof item === 'string' && this.apiKey
          ? item.split(this.apiKey).join('[redacted]')
          : item;
      }),
    ) as T;
  }

  // 【補足】MonitorDebugStore.create() から呼ばれる。ディレクトリ準備の完了をキューの先頭にし、
  // 失敗したら記録係を無効化する。
  prepare(start: Promise<void>): void {
    this.tail = start
      .then(() => this.emit('proactive.monitor_debug_started', {}))
      .catch(() => this.fail('initialization_failed'));
  }

  async start(): Promise<void> {
    await this.tail;
  }
  async flush(): Promise<void> {
    await this.tail;
  }

  // 【補足】Realtime 接続を張り直した（新しい transport 世代）ときに呼ばれる。応答待ちのリクエストは
  // 'recycled'（未完了）として閉じ、前の接続の未 commit メディアとセッション文脈を捨てる。
  beginTransport(transport: number): void {
    this.result({ status: 'recycled', incomplete: true });
    this.pending = [];
    this.pendingBytes = 0;
    this.session = [];
    this.previousRequest = undefined;
    this.activeRequest = undefined;
    this.transport = transport;
  }

  // 【補足】Realtime API へ送ったイベントを 1 件受け取る。閉じていれば無視。無効化済みなら、commit の
  // タイミングで「このリクエストは記録されなかった」ことだけをログに残す。記録中の例外は無効化で吸収する。
  sent(body: Record<string, unknown>): void {
    if (this.closed) return;
    if (this.disabled) {
      if (body['type'] === 'input_audio_buffer.commit')
        this.emit('proactive.monitor_request_skipped', {
          reason: this.disabledReason,
          retained: false,
        });
      return;
    }
    try {
      this.recordSent(body);
    } catch {
      this.fail('recording_failed');
    }
  }

  // 【補足】イベントの type ごとの処理:
  // - session.update / conversation.item.create: セッション文脈として保持
  // - input_audio_buffer.clear: 未 commit メディアを破棄（サーバー側のバッファも消えるため）
  // - input_image_buffer.append / input_audio_buffer.append: base64 をデコードして pending に追加
  //   （上限を超えたら無効化）
  // - input_audio_buffer.commit: ここまでのメディアを 1 リクエストとして保存（commit()）
  // - response.create: 直近リクエストのイベント列に追加し request.json を書き直す
  private recordSent(body: Record<string, unknown>): void {
    const type = body['type'];
    if (type === 'session.update' || type === 'conversation.item.create') {
      this.session.push(this.clean(body));
    } else if (type === 'input_audio_buffer.clear') {
      this.pending = [];
      this.pendingBytes = 0;
    } else if (
      type === 'input_image_buffer.append' ||
      type === 'input_audio_buffer.append'
    ) {
      const payload =
        type === 'input_image_buffer.append' ? body['image'] : body['audio'];
      if (typeof payload !== 'string') return;
      const bytes = Buffer.from(payload, 'base64');
      if (
        this.pendingBytes + this.queuedBytes + bytes.length >
        MAX_PENDING_BYTES
      ) {
        this.fail('pending_byte_limit');
        return;
      }
      this.pending.push({
        type,
        bytes,
        sentAt: Date.now(),
        ...(typeof body['event_id'] === 'string'
          ? { eventId: body['event_id'] }
          : {}),
      });
      this.pendingBytes += bytes.length;
    } else if (type === 'input_audio_buffer.commit') {
      this.commit(this.clean(body));
    } else if (type === 'response.create' && this.activeRequest) {
      const active = this.activeRequest;
      active.events.push(this.clean(body));
      this.enqueue(async () =>
        json(join(active.directory, 'request.json'), active.record),
      );
    }
  }

  // 【補足】直近リクエストに対するモデルの評価結果を response.json として保存する（1 リクエスト 1 回だけ）。
  // text が 128KiB（131,072 文字）を超える場合は切り詰めて textTruncated: true を付ける。
  result(value: Record<string, unknown>): void {
    if (this.disabled || !this.activeRequest || this.activeRequest.completed)
      return;
    try {
      const active = this.activeRequest;
      active.completed = true;
      const safe = this.clean({
        ...value,
        ...(typeof value['text'] === 'string' && value['text'].length > 131_072
          ? { text: value['text'].slice(0, 131_072), textTruncated: true }
          : {}),
      });
      this.enqueue(
        async () => {
          await json(join(active.directory, 'response.json'), safe);
          this.emit('proactive.monitor_request_result', {
            requestDirectory: active.directory,
          });
        },
        Buffer.byteLength(JSON.stringify(safe)),
      );
    } catch {
      this.fail('recording_failed');
    }
  }

  // 【補足】モニター停止時に呼ばれる。未完了リクエストを 'closed' で閉じ、保留中の書き込みが終わったら
  // ストアの管理対象から外す（release）。void は Promise を待たないことを明示する書き方。
  close(): void {
    if (this.activeRequest && !this.activeRequest.completed)
      this.result({ status: 'closed', incomplete: true });
    this.closed = true;
    this.pending = [];
    this.pendingBytes = 0;
    void this.tail.then(this.release);
  }
  // 【補足】prune() でこの記録係のディレクトリが削除されるときに呼ばれ、以後の記録を止める。
  evict(): void {
    if (this.disabled) return;
    this.emit('proactive.monitor_debug_evicted', { retained: false });
    this.disabled = true;
    this.disabledReason = 'evicted';
    this.pending = [];
    this.pendingBytes = 0;
    void this.tail.then(this.release);
  }

  // 【補足】input_audio_buffer.commit 時に、溜まったメディアを 1 リクエストとして保存する。
  // 1. pending を取り出して空にし、requests/<6 桁連番>/ のパスを決める。
  // 2. 画像は image-0001.jpg… として個別保存し、イベント列にはファイル名・サイズ・SHA-256 を記録する。
  //    音声はすべて連結して input.wav にし、イベント列には WAV 内のバイト位置（ヘッダー除く）を記録する。
  // 3. request.json を recordingStatus 'writing' で書き、画像・WAV を書いてから 'saved' で書き直す
  //    （途中で失敗したら 'writing' のまま残るので、不完全な記録だと分かる）。
  // previousRequest で前のリクエストとの連結を辿れるようにしている。
  private commit(event: Record<string, unknown>): void {
    const media = this.pending;
    const byteCost = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    const directory = join(
      this.directory,
      'requests',
      String(++this.sequence).padStart(6, '0'),
    );
    const events: Array<Record<string, unknown>> = [];
    const audio: Buffer[] = [];
    let audioOffset = 0;
    let imageIndex = 0;
    const images: Array<{ path: string; bytes: Buffer }> = [];
    for (const input of media) {
      if (input.type === 'input_image_buffer.append') {
        const path = `image-${String(++imageIndex).padStart(4, '0')}.jpg`;
        images.push({ path, bytes: input.bytes });
        events.push({
          type: input.type,
          image: path,
          bytes: input.bytes.length,
          sentAt: input.sentAt,
          eventId: input.eventId,
          sha256: createHash('sha256').update(input.bytes).digest('hex'),
        });
      } else {
        audio.push(input.bytes);
        events.push({
          type: input.type,
          audio: 'input.wav',
          byteOffset: audioOffset,
          bytes: input.bytes.length,
          sentAt: input.sentAt,
          eventId: input.eventId,
        });
        audioOffset += input.bytes.length;
      }
    }
    events.push(event);
    const record = {
      format: FORMAT,
      recordingStatus: 'writing',
      monitor: this.clean(this.info),
      request: this.sequence,
      transportGeneration: this.transport,
      createdAt: Date.now(),
      previousRequest: this.previousRequest,
      session: this.session.map((item) => this.clean(item)),
      audioFormat: {
        encoding: 'pcm16le',
        sampleRate: 16000,
        channels: 1,
        byteOffsetsExcludeWavHeader: true,
      },
      events,
    };
    this.previousRequest = basename(directory);
    this.activeRequest = { directory, record, events, completed: false };
    this.enqueue(async () => {
      await mkdir(directory, { mode: 0o700 });
      await json(join(directory, 'request.json'), record);
      for (const image of images)
        await writeFile(join(directory, image.path), image.bytes, {
          flag: 'wx',
          mode: 0o600,
        });
      await writeFile(join(directory, 'input.wav'), wav(audio), {
        flag: 'wx',
        mode: 0o600,
      });
      record.recordingStatus = 'saved';
      await json(join(directory, 'request.json'), record);
      this.emit('proactive.monitor_request_saved', {
        requestDirectory: directory,
        request: record.request,
        imageFrames: images.length,
        audioBytes: audioOffset,
      });
    }, byteCost);
  }

  // 【補足】書き込み処理を直列キュー（tail）の末尾につなぐ。byteCost はキュー滞留中のメモリ量として
  // queuedBytes に加算し、完了時（finally）に減算する。実行直前にも無効化とディレクトリの安全性を再確認し、
  // 失敗したら 'write_failed' で無効化する。
  private enqueue(operation: () => Promise<void>, byteCost = 0): void {
    if (this.disabled) return;
    if (this.pendingBytes + this.queuedBytes + byteCost > MAX_PENDING_BYTES) {
      this.fail('pending_byte_limit');
      return;
    }
    this.queuedBytes += byteCost;
    this.tail = this.tail
      .then(async () => {
        if (this.disabled) return;
        await privateDirectory(this.directory);
        await privateDirectory(join(this.directory, 'requests'));
        await operation();
      })
      .catch(() => this.fail('write_failed'))
      .finally(() => {
        this.queuedBytes -= byteCost;
      });
  }

  // 【補足】記録を恒久的に止める（1 回だけログを出す）。以後 sent()/result()/enqueue() は何もしない。
  private fail(reason: string): void {
    if (this.disabled) return;
    this.disabled = true;
    this.disabledReason = reason;
    this.pending = [];
    this.pendingBytes = 0;
    this.emit('proactive.monitor_debug_failed', { reason, incomplete: true });
  }

  private emit(event: string, details: Record<string, unknown>): void {
    try {
      this.log(event, {
        directory: this.directory,
        taskId: this.info.taskId,
        ...details,
      });
    } catch {
      /* Non-fatal diagnostics. */
      // （致命的でない診断情報なので、ログ出力の失敗は無視する）
    }
  }
}
