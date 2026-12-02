/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】このファイルの役割: Live（リアルタイム音声・映像会話）で、ブラウザ Host（Web Shell）から
// 送られてきた画面キャプチャ画像（JPEG）を、デーモン側のローカル一時ディレクトリへ安全に書き出す。
// - ネイティブ Host（packages/live-host）は自分でファイルを書きパスを渡してくるが、ブラウザは
//   このマシンのファイルシステムに触れられないため、デーモンが代わりに保存してパスを所有する。
// - 書き出したパスは capture_screen_context ツール
//   （packages/cli/src/acp-integration/live/capture-screen-context.ts）が読み取る。
// - 主な呼び出し元: packages/cli/src/serve/live/live-host-coordinator.ts（host.visual_capture_result
//   受信時に store()、シャットダウン時に dispose()）。
// - セキュリティ上の要点: 他ユーザーから読めない（0o700/0o600）ディレクトリ・ファイルであることを
//   検証し、ファイル名はランダム UUID にして Host 側に書き込み先を操作させない。

/** Long enough for the tool to read the capture, short enough to stay tidy. （ツールがキャプチャを読むのに十分な長さで、かつ散らからない程度に短い保持時間） */
const CAPTURE_FILE_TTL_MS = 60_000;

/** A capture older than this belonged to a run that is no longer around. （これより古いキャプチャは、既に終了した実行が残したものとみなす） */
const STALE_CAPTURE_AGE_MS = 5 * 60_000;

/**
 * POSIX mode bits are not meaningful on win32: `fs` reports a synthesized mode
 * with the group and other bits set, so a private-directory check written for
 * macOS rejects every directory there. Ownership on win32 comes from the ACL of
 * the per-user temp directory instead.
 *
 * 日本語
 * win32 では POSIX のモードビット（パーミッション）は意味を持たない。`fs` は group/other ビットが
 * 立った合成モードを返すため、macOS 向けに書いた「非公開ディレクトリか」の検査をそのまま使うと
 * win32 ではすべてのディレクトリが不合格になってしまう。win32 での所有権は、ユーザーごとの一時
 * ディレクトリの ACL（アクセス制御リスト）によって担保される。
 */
const CHECKS_POSIX_MODE = process.platform !== 'win32';

// 【補足】dispose() 後に store() が呼ばれた／書き込み中に dispose() された場合のエラーメッセージ。
const SHUTTING_DOWN = 'The Live capture store is shutting down.';

/**
 * What the coordinator needs of a store. It is an interface rather than the
 * class because the class keeps private state, which makes it nominally typed:
 * a test double could otherwise never stand in for it.
 *
 * 日本語
 * コーディネーター（live-host-coordinator.ts）がストアに求める機能。クラスではなくインターフェースに
 * しているのは、private な状態を持つクラスは名目的（nominal）に型付けされるため、そのままでは
 * テストダブル（モック）がクラスの代わりになれないからである。
 * 【補足】TypeScript は基本的に構造的型付け（structural typing）で、形が同じなら別の型でも代入できる。
 * ただし private メンバーを持つクラスは例外で、同じ宣言から来たものしか互換にならない（Java の
 * 名目的型付けに近い挙動）。そのため注入点の型をインターフェースにしている。
 */
export interface LiveVisualCaptureSink {
  /** Persists the image and returns the path the tool should read. （画像を永続化し、ツールが読むべきパスを返す） */
  store(image: Buffer): Promise<string>;
  /** Drops anything still held, on shutdown. （シャットダウン時に、まだ保持しているものをすべて破棄する） */
  dispose(): void;
}

/**
 * Where a browser Host's capture lands before `capture_screen_context` reads
 * it. A native Host writes its own file and hands over the path; a browser
 * cannot touch this machine, so the daemon persists the bytes it has already
 * validated and keeps ownership of the path. The default directory is the one
 * the native Host uses, so the tool's private-directory check covers both.
 *
 * 日本語
 * ブラウザ Host のキャプチャを、`capture_screen_context` が読む前に置いておく場所。ネイティブ Host は
 * 自分でファイルを書いてパスを渡してくるが、ブラウザはこのマシンに触れられないため、デーモンが
 * 検証済みのバイト列を保存し、そのパスの所有権を持ち続ける。既定のディレクトリはネイティブ Host と
 * 同じものなので、ツール側の「非公開ディレクトリ」検査が両方に適用される。
 */
export class LiveVisualCaptureStore implements LiveVisualCaptureSink {
  // 【補足】TTL 経過後に削除するためのタイマーと、そのタイマーが消すファイルパスの対応表。
  // dispose() で全タイマーを止めて即時削除するために保持する。
  private readonly cleanupTimers = new Map<NodeJS.Timeout, string>();
  private disposed = false;

  // 【補足】`private readonly` 付きのコンストラクタ引数はそのままフィールドになる（パラメータプロパティ）。
  // 既定値は OS の一時ディレクトリ配下の qwen-live-appshot。テストでは別ディレクトリを渡せる。
  constructor(
    private readonly captureDirectory = join(tmpdir(), 'qwen-live-appshot'),
  ) {}

  /**
   * Writes an already validated JPEG and returns its path. The caller is the
   * only source of the file name, so a Host cannot steer the write.
   *
   * 日本語
   * 検証済みの JPEG を書き出し、そのパスを返す。ファイル名を決めるのはこのメソッドだけなので、
   * Host が書き込み先を操作することはできない。
   * 【補足】処理手順: 1) 破棄済みなら拒否 2) ディレクトリを用意・非公開か検証・古いファイル掃除
   * 3) UUID 名で排他的に書き込み 4) 書き込み中に破棄されていたら消して拒否 5) TTL 削除を予約。
   */
  async store(image: Buffer): Promise<string> {
    if (this.disposed) throw new Error(SHUTTING_DOWN);
    await this.prepareCaptureDirectory();
    const path = join(this.captureDirectory, `${randomUUID()}.jpg`);
    await this.writePrivateCapture(path, image);
    // A capture still being written when the daemon shuts down was not yet
    // registered for cleanup, so `dispose()` could not have removed it. Undo it
    // here rather than leaving it for the next run's stale sweep, which may be
    // a long way off.
    //
    // 日本語
    // デーモン停止時にまだ書き込み中だったキャプチャは、削除対象として登録される前なので `dispose()` では
    // 消せていない。次回起動時の古いファイル掃除（いつになるか分からない）に任せず、ここで取り消す。
    if (this.disposed) {
      await unlink(path).catch(() => undefined);
      throw new Error(SHUTTING_DOWN);
    }
    this.scheduleCleanup(path);
    return path;
  }

  // 【補足】シャットダウン時に live-host-coordinator.ts から呼ばれる。以降の store() を拒否し、
  // 予約済みの TTL タイマーを止めて対象ファイルを即座に削除する（削除失敗は無視）。
  dispose(): void {
    this.disposed = true;
    for (const [timer, path] of this.cleanupTimers) {
      clearTimeout(timer);
      void unlink(path).catch(() => undefined);
    }
    this.cleanupTimers.clear();
  }

  // 【補足】CAPTURE_FILE_TTL_MS 後にファイルを削除するタイマーを登録する。`unref()` により、
  // このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
  private scheduleCleanup(path: string): void {
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(timer);
      void unlink(path).catch(() => undefined);
    }, CAPTURE_FILE_TTL_MS);
    timer.unref?.();
    this.cleanupTimers.set(timer, path);
  }

  // 【補足】保存先ディレクトリを 0o700（所有者のみ）で作成し、lstat で「本物のディレクトリで、
  // シンボリックリンクではなく、group/other に権限がない」ことを確認する。シンボリックリンク攻撃や
  // 他ユーザーが先に作ったディレクトリを使わされるのを防ぐため。最後に古いキャプチャを掃除する。
  private async prepareCaptureDirectory(): Promise<void> {
    await mkdir(this.captureDirectory, { recursive: true, mode: 0o700 });
    const directoryStat = await lstat(this.captureDirectory);
    if (
      !directoryStat.isDirectory() ||
      directoryStat.isSymbolicLink() ||
      (CHECKS_POSIX_MODE && (directoryStat.mode & 0o077) !== 0)
    ) {
      throw new Error('The Live capture directory is not private.');
    }
    await this.removeStaleCaptures();
  }

  private async writePrivateCapture(
    path: string,
    image: Buffer,
  ): Promise<void> {
    try {
      // `wx` and the check below cannot fail on a POSIX tmpfs, because the name
      // is a fresh UUID chosen after the directory was verified and `writeFile`
      // already applied the mode. They are kept for the filesystems where that
      // is not true — a mount that ignores the requested mode, or a path that
      // something else got to first — where the cost of being wrong is a
      // screenshot readable by another user.
      //
      // 日本語
      // POSIX の tmpfs 上では `wx` と下の検査が失敗することはない。名前はディレクトリ検証後に選んだ新しい
      // UUID であり、`writeFile` がモードを既に適用しているからだ。それでも残しているのは、そうならない
      // ファイルシステム（要求したモードを無視するマウントや、別の何かが先にそのパスを作っていた場合）
      // のためで、間違えたときの代償は「他ユーザーが読めるスクリーンショット」になる。
      // 【補足】flag 'wx' は「書き込み用に開くが、既に存在すれば失敗する」（O_CREAT | O_EXCL 相当）。
      // 失敗時は catch で書きかけのファイルを消してからエラーを再送出する。
      await writeFile(path, image, { flag: 'wx', mode: 0o600 });
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size !== image.byteLength ||
        (CHECKS_POSIX_MODE && (stat.mode & 0o077) !== 0)
      ) {
        throw new Error('The Live capture file is not private.');
      }
    } catch (error) {
      await unlink(path).catch(() => undefined);
      throw error;
    }
  }

  // 【補足】ディレクトリ内で更新時刻が STALE_CAPTURE_AGE_MS より古いファイルを並列（Promise.all）で削除する。
  // 前回の実行がクラッシュ等で TTL 削除できずに残したキャプチャを片付けるため。読めない場合は何もしない。
  private async removeStaleCaptures(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.captureDirectory, { withFileTypes: true });
    } catch {
      return;
    }
    const cutoff = Date.now() - STALE_CAPTURE_AGE_MS;
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const path = join(this.captureDirectory, entry.name);
        try {
          const stat = await lstat(path);
          if (stat.isFile() && stat.mtimeMs < cutoff) await unlink(path);
        } catch {
          /* another reader may have removed it already */
          // 別の読み手が既に削除したのかもしれない（その場合のエラーは無視する）
        }
      }),
    );
  }
}
