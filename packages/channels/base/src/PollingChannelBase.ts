// 【補足】このファイルの役割: Webhook/WebSocket ではなく「定期的に API を問い合わせる（ポーリング）」
// 方式のチャネルアダプター用の抽象基底クラス。ChannelBase を継承し、次を共通化する:
//   - ポーリングループ（pollOnce() を呼び、成功なら pollInterval 待機、失敗なら指数バックオフ）
//   - カーソル（どこまで読んだかの位置情報）のディスク永続化と、旧配置からの読み込み
//   - 中断可能な待機（AbortController）と、チャネルイベント（poll の成否）の記録
// サブクラス: packages/channels/github/src/GithubAdapter.ts、gitlab/src/GitlabAdapter.ts、
// aone/src/AoneAdapter.ts、dws/src/dws-channel.ts。サブクラスは pollOnce()/createInitialCursor() を実装し、
// connect()/disconnect() で startPollLoop()/stopPollLoop() を呼ぶ（例: GithubAdapter）。
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { ChannelBaseOptions } from './ChannelBase.js';
import { ChannelBase } from './ChannelBase.js';
import type { ChannelEventDetail } from './channel-events.js';
import type { ChannelConfig } from './types.js';
import { getGlobalQwenDir, getWorkspaceScopeDirName } from './paths.js';
import { sanitizeLogText } from './sanitize.js';

// 【補足】ポーリング失敗時のバックオフ: 2 秒から始めて失敗ごとに倍、最大 30 秒。
const INITIAL_BACKOFF = 2_000;
const MAX_BACKOFF = 30_000;

/**
 * Inclusive bounds the poll loop enforces at runtime. Node clamps a timeout
 * above its 32-bit range to 1ms and rounds a sub-millisecond one to ~1ms, so
 * either end left open turns the loop into a hot loop that burns the platform's
 * rate quota. The descriptor vocabulary has only an exclusive lower bound, so
 * the inclusive floor a field documents is enforced here; a plugin declares
 * `maximum: MAX_POLL_INTERVAL_MS` so the two cannot drift apart.
 *
 * 日本語
 * ポーリングループが実行時に強制する（両端を含む）範囲。Node は 32 ビット範囲を超えるタイムアウトを
 * 1ms に丸め、1ms 未満のタイムアウトも約 1ms に丸めるため、どちらの端を開けておいてもループが
 * ビジーループ化し、プラットフォームのレート上限（quota）を食いつぶす。設定記述子（descriptor）の
 * 語彙には「より大きい（排他的）下限」しかないため、フィールドが文書化している両端含みの下限は
 * ここで強制する。プラグインは `maximum: MAX_POLL_INTERVAL_MS` を宣言し、両者がずれないようにする。
 * 【補足】86_400_000ms = 1 日。packages/channels/email/src/index.ts などが設定スキーマの上限として参照する。
 */
export const MIN_POLL_INTERVAL_MS = 1;
export const MAX_POLL_INTERVAL_MS = 86_400_000;

// 【補足】ジェネリクス <Cursor> はサブクラスごとのカーソル型（例: 最終取得時刻や ID を持つオブジェクト）。
// Java のジェネリクスと同様だが、実行時には型情報が消える（validateCursor で形を確認する理由）。
// abstract class は Java と同じく直接 new できず、abstract メソッドの実装をサブクラスに強制する。
export abstract class PollingChannelBase<Cursor> extends ChannelBase {
  // 【補足】現在の読み取り位置。pollOnce() 内でサブクラスが更新し、成功後に saveCursor() で保存される。
  protected cursor: Cursor;
  private abortController = new AbortController();
  private running = false;
  private consecutiveErrors = 0;
  private pollEventDetail: ChannelEventDetail | undefined;

  /**
   * Attaches adapter-specific counters (for example how many notifications a
   * poll returned) to the poll event the base class records when the poll
   * settles. The value is consumed once, by the poll it belongs to.
   *
   * 日本語
   * アダプター固有のカウンター（例: 1 回のポーリングで返った通知数）を、ポーリング完了時に
   * 基底クラスが記録する poll イベントに添付する。値は、それが属するポーリングで一度だけ消費される。
   */
  protected setPollEventDetail(detail: ChannelEventDetail | undefined): void {
    this.pollEventDetail = detail;
  }

  // 【補足】中断可能な sleep。stopPollLoop() で abort されると即座に resolve し、ループが待たずに終わる。
  // 1. 既に中断済みなら即 resolve
  // 2. setTimeout で ms 後に resolve（その際 abort リスナーを外してリークを防ぐ）
  // 3. abort イベントが来たらタイマーを消して即 resolve（`{ once: true }` で 1 回だけ発火）
  // reject しないので、呼び出し側は例外処理なしで「待ち終わった」ことだけを扱える。
  protected abortableSleep(ms: number): Promise<void> {
    const signal = this.abortController.signal;
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  constructor(
    name: string,
    config: ChannelConfig,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
    // 【補足】保存済みカーソルがあれば再開位置として使い、無ければ（または不正なら）初期カーソルを作る。
    // 注意: ここはサブクラスのコンストラクタ本体より前に実行されるため、createInitialCursor() の中で
    // サブクラス自身のフィールド初期化に依存すると未初期化の値を読む（TS/JS のクラス初期化順序）。
    this.cursor = this.loadCursorFromDisk() ?? this.createInitialCursor();
  }

  // 【補足】1 回分のポーリング処理（API 取得 → メッセージ処理 → this.cursor 更新）。例外を投げると
  // runLoop() がバックオフしてリトライし、カーソルは保存されない（同じ範囲を次回やり直す）。
  protected abstract pollOnce(): Promise<void>;
  // 【補足】保存済みカーソルが無いときの初期カーソル（通常は「今」から読み始める位置）。
  protected abstract createInitialCursor(): Cursor;

  // 【補足】ディスクから読んだ JSON がカーソルとして使えるかを確認する。既定実装は「プレーンオブジェクト
  // かどうか」だけを見る。サブクラスはより厳密な検証をオーバーライドできる。null を返すと初期カーソルを使う。
  protected validateCursor(parsed: unknown): Cursor | null {
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return null;
    return parsed as Cursor;
  }

  // 【補足】ポーリング間隔（ミリ秒）の getter。設定 pollInterval が有効な正の数なら
  // [MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS] に収めて使い、未設定・不正なら既定 60 秒。
  protected get pollInterval(): number {
    const configured: unknown = this.config.pollInterval;
    if (
      typeof configured === 'number' &&
      Number.isFinite(configured) &&
      configured > 0
    ) {
      // Node clamps a timeout above its 32-bit range to 1ms, which would turn
      // the poll loop into a hot loop that burns the platform's rate quota.
      // Clamp rather than fall back: an interval between one day and that limit
      // was honoured before this ceiling existed and is not a hot loop, so
      // replacing it with 60s would multiply the poll rate by orders of
      // magnitude. One day matches the ceiling Email enforces and GitHub
      // declares.
      //
      // The low end needs the same treatment from the other direction: a
      // fractional interval such as 0.5 passes the descriptor's exclusive
      // lower bound and the store, and setTimeout rounds it to ~1ms.
      //
      // 日本語
      // Node は 32 ビット範囲を超えるタイムアウトを 1ms に丸めるため、ポーリングループがビジーループ化し
      // プラットフォームのレート上限を食いつぶしてしまう。既定値に戻すのではなく上限で切り詰める
      // （clamp）: 1 日からその限界までの間隔は、この上限ができる前から尊重されておりビジーループでも
      // ないので、60 秒に置き換えるとポーリング頻度が桁違いに増える。1 日は Email が強制し GitHub が
      // 宣言している上限と同じ。
      //
      // 下限も逆方向から同じ扱いが必要: 0.5 のような小数の間隔は、記述子の排他的下限と設定ストアを
      // 通過してしまい、setTimeout はそれを約 1ms に丸める。
      return Math.min(
        Math.max(configured, MIN_POLL_INTERVAL_MS),
        MAX_POLL_INTERVAL_MS,
      );
    }
    return 60_000;
  }

  // 【補足】カーソルをディスクに保存する。カーソルには API の位置情報が入るため、ディレクトリは 0o700、
  // ファイルは 0o600（所有者のみ読み書き）にする。一時ファイルに書いてから rename するので、
  // 書き込み途中でクラッシュしても壊れたカーソルファイルは残らない（アトミックな置き換え）。
  protected saveCursor(): void {
    const path = this.cursorPath();
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // A directory we do not own stays as created; the write below still
      // decides whether this channel can use it.
      // 自分が所有していないディレクトリは作成時のままにする。このチャネルが使えるかどうかは
      // 下の書き込みの成否で決まる。
    }
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.cursor) + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // A mode we cannot tighten (a mount without Unix permissions) must
      // not block the cursor write; the rename below still publishes it.
      // 権限を絞れない場合（Unix パーミッションの無いマウントなど）でもカーソルの書き込みを妨げてはならない。
      // 下の rename でファイルは公開される。
    }
    renameSync(tmp, path);
  }

  // 【補足】ポーリングループを開始する（多重起動は running フラグで防止）。AbortController は使い捨てなので
  // 開始のたびに作り直す。runLoop() は await せずに起動するだけ（fire-and-forget）で、
  // 呼び出し元はループ終了を待たずに戻る。pollOnce()/saveCursor() の例外はループ内で catch される。
  protected startPollLoop(): void {
    if (this.running) return;
    this.running = true;
    this.consecutiveErrors = 0;
    this.abortController = new AbortController();
    this.runLoop();
  }

  // 【補足】ループ停止。running を下げ、abort で待機中の abortableSleep() を即座に起こす。
  // 実行中の pollOnce() 自体は中断しない（終了後にループ条件で抜ける）。
  protected stopPollLoop(): void {
    this.running = false;
    this.abortController.abort();
  }

  private async runLoop(): Promise<void> {
    const signal = this.abortController.signal;
    while (this.running && !signal.aborted) {
      const startedAt = Date.now();
      // The adapter populates the detail while its poll runs, so it is reset
      // here and consumed after the poll settles — reading it up front would
      // record the previous poll's counters against this poll's timestamp.
      // 詳細情報はアダプターがポーリング実行中に書き込むので、ここでリセットし、ポーリング完了後に消費する
      // — 先に読むと、前回のポーリングのカウンターを今回のタイムスタンプで記録してしまう。
      this.pollEventDetail = undefined;
      try {
        await this.pollOnce();
        this.saveCursor();
        this.consecutiveErrors = 0;
        const detail = this.pollEventDetail;
        this.pollEventDetail = undefined;
        this.recordChannelEvent({
          type: 'poll',
          outcome: 'ok',
          durationMs: Date.now() - startedAt,
          ...(detail ? { detail } : {}),
        });
      } catch (err) {
        // 【補足】失敗時: 連続失敗数から指数バックオフ（2s, 4s, 8s, ... 最大 30s）を計算し、
        // stderr への警告と 'failed' の poll イベントを記録して待機後に再試行する。
        // continue で通常の pollInterval 待機をスキップする。
        this.consecutiveErrors++;
        const backoff = Math.min(
          INITIAL_BACKOFF * 2 ** (this.consecutiveErrors - 1),
          MAX_BACKOFF,
        );
        const detail = this.pollEventDetail;
        this.pollEventDetail = undefined;
        const message = sanitizeLogText(
          err instanceof Error ? err.message : String(err),
          200,
        );
        process.stderr.write(
          `[Channel:${this.name}] poll error (attempt ${this.consecutiveErrors}), backing off ${backoff}ms: ${message}\n`,
        );
        this.recordChannelEvent({
          type: 'poll',
          outcome: 'failed',
          durationMs: Date.now() - startedAt,
          error: message,
          detail: {
            ...(detail ?? {}),
            consecutiveErrors: this.consecutiveErrors,
            backoffMs: backoff,
          },
        });
        await this.abortableSleep(backoff);
        continue;
      }
      await this.abortableSleep(this.pollInterval);
    }
  }

  // 【補足】カーソルを読み込む。新しい（ワークスペース別）パス → 旧パスの順に試す。
  // ファイルが無い（ENOENT）ときだけ次の候補へ進み、空ファイル・JSON 破損・その他の I/O エラーでは
  // null（＝初期カーソルから開始）を返す。
  private loadCursorFromDisk(): Cursor | null {
    for (const path of [this.cursorPath(), this.legacyCursorPath()]) {
      try {
        const raw = readFileSync(path, 'utf-8').trim();
        if (!raw) return null;
        return this.validateCursor(JSON.parse(raw));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
    }
    return null;
  }

  // 【補足】現行のカーソル保存先: `<qwen-home>/channels/<workspace-scope>/<name>-<hash>-poll-cursor.json`。
  // ワークスペースごとに分けることで、同名チャネルを使う別ワークスペースと位置情報を共有しない。
  private cursorPath(): string {
    return join(
      getGlobalQwenDir(),
      'channels',
      getWorkspaceScopeDirName(this.config.cwd),
      this.cursorFileName(),
    );
  }

  /**
   * Pre-scoping layout: one file directly under `channels/`, shared by every
   * workspace running a channel of this name. Read only, so an upgrade keeps
   * its cursor; the next save lands in the scoped path and the legacy file
   * stays for other workspaces (and older versions) to read.
   *
   * 日本語
   * スコープ導入前の配置: `channels/` 直下の 1 ファイルで、この名前のチャネルを動かすすべての
   * ワークスペースが共有していた。読み取り専用なので、アップグレード後もカーソルが引き継がれる。
   * 次の保存はスコープ付きのパスに書かれ、旧ファイルは他のワークスペース（や旧バージョン）が
   * 読めるように残る。
   */
  private legacyCursorPath(): string {
    return join(getGlobalQwenDir(), 'channels', this.cursorFileName());
  }

  // 【補足】カーソルのファイル名。チャネル名の英数字以外を `_` に置換（パス走査を防ぐ）して 200 文字に制限し、
  // 置換で別名同士が衝突しないよう元の名前の SHA-256 先頭 16 桁を付ける。
  private cursorFileName(): string {
    const encoded = this.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 200);
    const hash = createHash('sha256')
      .update(this.name)
      .digest('hex')
      .slice(0, 16);
    return `${encoded}-${hash}-poll-cursor.json`;
  }
}
