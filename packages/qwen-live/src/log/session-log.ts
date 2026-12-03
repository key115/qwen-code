/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Append-only JSONL log for one live session. This is the only durable
 * record of a call (the harness no longer records live conversations), and
 * doubles as the timing-bug forensics source: event names line up with the
 * orchestrator's state machine.
 *
 * Redaction rules: never log API keys or raw audio; screenshots are logged
 * as asset ids, not bytes.
 *
 * 日本語
 * 1 つの Live セッション（通話）用の追記専用（append-only）JSONL ログ。通話の唯一の永続的な記録であり
 * （ハーネスはもう Live の会話を記録しない）、タイミング系バグの事後解析（forensics）の材料も兼ねる。
 * イベント名はオーケストレーターの状態機械（state machine）と対応している。
 *
 * 秘匿ルール（redaction）: API キーや生の音声データは決してログに書かない。スクリーンショットは
 * バイト列ではなくアセット ID として記録する。
 */

// 【補足】このファイルの役割: SessionLog クラスを提供し、1 通話分のイベントを
// <directory>/<liveSessionId>.jsonl に 1 行 1 JSON で追記する。サイズ上限（既定 32MiB）を超えると
// 既存ファイルを <name>.jsonl.1, .2 … にリネームしてローテーションする。
// - 生成元: packages/qwen-live/src/daemon.ts（<dataDir>/sessions に作成）
// - 書き込み元: packages/qwen-live/src/orchestrator/live-session.ts の LiveSession が this.log.write() を呼ぶ
// - テスト: packages/qwen-live/src/log/session-log.test.ts

import {
  createWriteStream,
  mkdirSync,
  openSync,
  renameSync,
  type WriteStream,
} from 'node:fs';
import { join } from 'node:path';

// 【補足】ローテーション閾値の既定値（32MiB）。SessionLogOptions.maxBytes で上書き可能。
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

// 【補足】ログに書けるイベント種別のユニオン型（文字列リテラル型の列挙）。Java の enum に近いが、
// 実行時には単なる文字列で、型チェックだけがコンパイル時に行われる。

export type SessionLogEventType =
  | 'session.start'
  | 'session.end'
  | 'vad.speech_started'
  | 'vad.speech_stopped'
  | 'transcript.user'
  | 'transcript.assistant'
  | 'response.created'
  | 'response.done'
  | 'response.cancelled'
  | 'tool.call'
  | 'tool.result'
  | 'backend.event'
  | 'inject.context'
  | 'inject.speech'
  | 'permission.request'
  | 'permission.decision'
  | 'playback.started'
  | 'playback.cleared'
  | 'error';

// 【補足】コンストラクタ引数。now はテストで時刻を固定するための注入点（既定は Date.now）。
export interface SessionLogOptions {
  directory: string;
  liveSessionId: string;
  maxBytes?: number;
  now?: () => number;
}

// 【補足】状態フィールド:
// - seq: 行ごとの連番（ts が同一ミリ秒でも順序を復元できるように付ける）
// - bytes: 現在のファイルに書いたバイト数（ローテーション判定用。プロセス起動前の既存サイズは数えない）
// - rotations: ローテーション回数（リネーム先の接尾辞 .1, .2 … に使う）
// - failed / closed: 失敗後・close 後は write() を黙って無視する
export class SessionLog {
  private stream: WriteStream | undefined;
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private seq = 0;
  private bytes = 0;
  private rotations = 0;
  private failed = false;
  private closed = false;

  constructor(private readonly options: SessionLogOptions) {
    this.path = join(options.directory, `${options.liveSessionId}.jsonl`);
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.now = options.now ?? Date.now;
  }

  /**
   * Logging must never take the call down: failures flip to no-op mode, and
   * writes after close() are dropped (a reopened stream would only lose its
   * buffer at process.exit).
   *
   * 日本語
   * ログ出力が通話を巻き込んで落としてはならない: 失敗したら何もしないモード（no-op）に切り替え、
   * close() 後の書き込みは捨てる（ストリームを開き直しても process.exit 時にそのバッファが失われるだけのため）。
   *
   * 【補足】1 行を JSON にしてバイト数を計算し、上限を超えるなら先に rotate() してから書く。
   * WriteStream.write() は非同期にバッファリングされるので、ここでは完了を待たない。
   */
  write(type: SessionLogEventType, payload: Record<string, unknown>): void {
    if (this.failed || this.closed) return;
    try {
      const line = `${JSON.stringify({
        ts: this.now(),
        seq: ++this.seq,
        type,
        payload,
      })}\n`;
      const bytes = Buffer.byteLength(line);
      if (this.bytes + bytes > this.maxBytes) {
        this.rotate();
      }
      this.ensureStream().write(line);
      this.bytes += bytes;
    } catch {
      this.failed = true;
    }
  }

  /** Terminal: later write() calls are documented no-ops. （終端操作: これ以降の write() 呼び出しは仕様どおり何もしない。） */
  // 【補足】stream.end() のコールバックで、バッファがすべて書き出されるまで待ってから解決する Promise を返す。
  async close(): Promise<void> {
    this.closed = true;
    const stream = this.stream;
    this.stream = undefined;
    if (!stream) return;
    await new Promise<void>((resolve) => {
      stream.end(() => {
        resolve();
      });
    });
  }

  get filePath(): string {
    return this.path;
  }

  private ensureStream(): WriteStream {
    if (!this.stream) {
      mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
      // Open synchronously so the file exists on disk before write() returns;
      // rotate() relies on a synchronous rename of an existing path.
      // 同期的に open して、write() が戻る前にファイルがディスク上に存在するようにする。
      // rotate() は既存パスの同期リネームを前提にしているため。
      // 【補足】'a' は追記モード、0o600 は所有者のみ読み書き可（会話内容を含むため）。
      // ディレクトリも 0o700 で作る。ストリームの 'error' イベントでも no-op モードへ移る。
      const fd = openSync(this.path, 'a', 0o600);
      this.stream = createWriteStream(this.path, { fd });
      this.stream.on('error', () => {
        this.failed = true;
      });
    }
    return this.stream;
  }

  /**
   * Rotation must complete before the next line is written, or the freshly
   * reopened stream would share the old inode and the rename would drag it
   * along (observed as reordered lines in the rotated file and a missing
   * main file). Rename synchronously first, then let the old stream flush
   * its remaining buffer into the rotated file it already points at.
   *
   * 日本語
   * ローテーションは次の行を書く前に完了していなければならない。そうしないと、開き直した新しい
   * ストリームが古い inode を共有してしまい、リネームでそれごと移動されてしまう（ローテーション後の
   * ファイルで行の順序が入れ替わり、メインファイルが消える現象として観測された）。
   * そこで先に同期的にリネームし、その後で古いストリームが（既に指している）ローテーション先ファイルへ
   * 残りのバッファを書き出すに任せる。
   *
   * 【補足】古いストリームは fd を保持しているため、リネーム後も同じファイル（.N）へ書き続けられる。
   * 新しいストリームは次の ensureStream() で元のパスに作り直される。
   */
  private rotate(): void {
    const stream = this.stream;
    this.stream = undefined;
    this.bytes = 0;
    const rotatedTo = `${this.path}.${++this.rotations}`;
    try {
      renameSync(this.path, rotatedTo);
    } catch {
      /* nothing to rotate */
      // （訳）ローテーションする対象（ファイル）がない。
    }
    stream?.end();
  }
}
