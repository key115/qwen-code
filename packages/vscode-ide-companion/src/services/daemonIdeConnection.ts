/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-backed IDE connection spike. It mirrors the ACP process connection
 * shape while replacing the local child process with a qwen serve session.
 *
 * 日本語
 * デーモン（qwen serve）を使う IDE 接続の試作（spike）。ACP のプロセス接続（acpConnection.ts）と
 * 同じ形のインターフェースを持ちつつ、ローカルの子プロセスの代わりに qwen serve のセッションを使う。
 */

// 【補足】このファイルの役割:
// 従来の方式（AcpConnection）は、拡張が qwen CLI を子プロセスとして起動し、標準入出力で ACP（JSON-RPC）を話す。
// こちらは qwenDaemonProcess.ts が起動した HTTP デーモン（qwen serve）に、@qwen-code/sdk の DaemonClient で接続する。
// - プロンプト送信: HTTP リクエスト（session.prompt）
// - エージェントからの通知（ストリーミング出力、ツール実行の許可要求など）: SSE 等のイベントストリーム（session.events）
//   を非同期ジェネレーターで読み続ける「イベントポンプ（pumpEvents）」で受け取り、コールバックへ振り分ける
// コールバック（onSessionUpdate / onPermissionRequest など）は AcpConnection と同じ名前・形にしてあり、
// 上位層（QwenAgentManager 等）が接続方式を意識せずに使えることを狙っている。
// 現時点ではテスト（daemonIdeConnection.test.ts）以外からは参照されていない。

import { logger } from '../utils/logger.js';
import type {
  ContentBlock,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
// This SDK is intentionally statically imported so the VSIX bundling path can
// include it; keep it pure JS with no native runtime dependency assumptions.
//
// 日本語
// この SDK は、VSIX（拡張機能パッケージ）のバンドル処理に含まれるよう、意図的に静的 import している。
// ネイティブなランタイム依存を前提としない、純粋な JS のままにしておくこと。
// 【補足】動的 import（await import(...)）にするとバンドラーが依存を検出できず、配布物から漏れる恐れがある。
import {
  DaemonClient,
  DaemonSessionClient as SdkDaemonSessionClient,
} from '@qwen-code/sdk';
import type { AskUserQuestionRequest } from '../types/acpTypes.js';
import type { PromptSubmissionOptions } from '../types/connectionTypes.js';

// 【補足】デーモンから届く 1 件のイベント。
// - id: イベントの通し番号。切断後の再接続時に「ここまで受信済み」を伝え、続きから再送（replay）してもらうのに使う
// - v: イベント形式のバージョン（現在は 1 固定。`1` はリテラル型で、1 以外は型エラーになる）
// - type: 'session_update' / 'permission_request' / 'session_died' など
// - originatorClientId: イベントのきっかけを作ったクライアントの ID（複数クライアント接続時の識別用）
export interface DaemonIdeEvent {
  id?: number;
  v: 1;
  type: string;
  data: unknown;
  originatorClientId?: string;
}

// 【補足】プロンプト 1 回分の結果。stopReason は 'end_turn' / 'cancelled' など、ターンが終わった理由。
// `[key: string]: unknown` はインデックスシグネチャで、「その他の任意のキーも持ちうる」ことを表す。
export interface DaemonIdePromptResult {
  stopReason?: string;
  [key: string]: unknown;
}

export interface DaemonIdeSetModelResult {
  [key: string]: unknown;
}

// 【補足】デーモン上の 1 セッションを操作するクライアントの抽象。本番では @qwen-code/sdk の
// DaemonSessionClient がこの形を満たし、テストではモックに差し替える（sessionFactory 経由）。
// - prompt: プロンプトを送り、ターン終了まで待つ
// - events: イベントストリームを AsyncGenerator（`for await` で順に取り出せる非同期の列）として返す。
//   resume=true と lastEventId で、取りこぼした分から再開できる
// - cancel: 実行中のターンを中断する / setModel: モデル切り替え
// - respondToPermission: ツール実行の許可要求に回答する（受理されたら true）
// `setLastEventId?(...)` のようにメソッド名に `?` が付くと、実装側が持っていなくてもよい任意メソッドになる。
export interface DaemonIdeSessionClient {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly lastEventId?: number;
  setLastEventId?(lastEventId: number | undefined): void;
  prompt(
    req: { prompt: ContentBlock[]; _meta?: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<DaemonIdePromptResult>;
  events(opts?: {
    signal?: AbortSignal;
    lastEventId?: number;
    resume?: boolean;
  }): AsyncGenerator<DaemonIdeEvent>;
  cancel(): Promise<void>;
  setModel(modelId: string): Promise<DaemonIdeSetModelResult>;
  respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean>;
}

// 【補足】セッション作成に必要な情報。baseUrl / token は qwenDaemonProcess.ts の QwenDaemonRuntime の値。
// modelServiceId は使うモデルサービスの指定、lastEventId は再接続時の再開位置。
export interface DaemonIdeSessionFactoryOptions {
  baseUrl: string;
  token?: string;
  workspaceCwd?: string;
  modelServiceId?: string;
  lastEventId?: number;
}

// 【補足】セッションクライアントを作る関数の型（Java の関数型インターフェースに相当）。
// テストで差し替えられるよう、生成処理を外から注入できる形（依存性注入）にしている。
export type DaemonIdeSessionFactory = (
  opts: DaemonIdeSessionFactoryOptions,
) => Promise<DaemonIdeSessionClient>;

export interface DaemonIdeConnectionOptions
  extends DaemonIdeSessionFactoryOptions {
  sessionFactory?: DaemonIdeSessionFactory;
}

// 【補足】`value is Record<string, unknown>` は型ガード（type guard）。true を返した後の分岐では、
// コンパイラが value をオブジェクトとして扱えるようになる。unknown 型のイベントデータを安全に読むために使う。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// 【補足】ホスト名がループバック（自マシン内のみ）かどうかを判定する。
// 対象: 'localhost'、IPv6 の '::1'、IPv4 の 127.x.x.x、IPv4 射影 IPv6（'::ffff:127.0.0.1' など）。
// URL の IPv6 表記 '[::1]' の角括弧は先に取り除く。
// トークンを外部ホストへ送ってしまわないための安全策として validateDaemonBaseUrl から使われる。
export function isLoopbackHostname(hostname: string): boolean {
  // Keep this client-side policy aligned with
  // packages/cli/src/serve/loopback-binds.ts when daemon bind rules change.
  //
  // 日本語
  // デーモン側のバインド規則を変えるときは、このクライアント側の判定を
  // packages/cli/src/serve/loopback-binds.ts と一致させておくこと。
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized === '::1') {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    return isLoopbackHostname(normalized.slice('::ffff:'.length));
  }
  const parts = normalized.split('.');
  return (
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((part) => {
      const value = Number(part);
      return /^\d+$/.test(part) && value >= 0 && value <= 255;
    })
  );
}

// 【補足】デーモンの URL を検証し、正規化した文字列を返す。次のいずれかなら例外を投げる:
// 1) http/https 以外のスキーム 2) URL に認証情報（user:pass@）が含まれる 3) ループバック以外のホスト
// 認証トークンを付けて送る先なので、意図しない外部サーバーに送らないための防御。
function validateDaemonBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Daemon baseUrl must use http or https scheme');
  }
  if (url.username || url.password) {
    throw new Error('Daemon baseUrl must not contain credentials');
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new Error(
      `Daemon baseUrl must target a loopback address, got "${url.hostname}"`,
    );
  }
  return url.href;
}

// 【補足】文字列のプロンプトを ACP の ContentBlock 配列（[{ type: 'text', text }]）に揃える。
// 既に配列ならそのまま返す（画像や添付ファイルを含む場合は呼び出し側が配列で渡す）。
function normalizePrompt(prompt: string | ContentBlock[]): ContentBlock[] {
  return typeof prompt === 'string'
    ? ([{ type: 'text', text: prompt }] as ContentBlock[])
    : prompt;
}

function toSafeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】permission_request イベントのデータが最低限の形（requestId 文字列・toolCall オブジェクト・options 配列）を
// 満たすかを確認する型ガード。満たさないデータは不正として無視される。
function isPermissionRequestData(
  value: unknown,
): value is RequestPermissionRequest & { requestId: string } {
  return (
    isRecord(value) &&
    typeof value['requestId'] === 'string' &&
    isRecord(value['toolCall']) &&
    Array.isArray(value['options'])
  );
}

// 【補足】本番用のセッションファクトリーを作る。@qwen-code/sdk の DaemonClient でデーモンに接続し、
// 同じワークスペースの既存セッションがあればそれに参加（attach）、なければ新規作成する（createOrAttach）。
// lastEventId が指定されていれば、イベントの再開位置として SDK 側にも設定する。
export function createSdkDaemonSessionFactory(): DaemonIdeSessionFactory {
  return async (opts: DaemonIdeSessionFactoryOptions) => {
    const daemon = new DaemonClient({
      baseUrl: validateDaemonBaseUrl(opts.baseUrl),
      token: opts.token,
    });
    const session = await SdkDaemonSessionClient.createOrAttach(daemon, {
      workspaceCwd: opts.workspaceCwd,
      modelServiceId: opts.modelServiceId,
    });
    if (opts.lastEventId !== undefined) {
      session.setLastEventId?.(opts.lastEventId);
    }
    return session;
  };
}

// 【補足】デーモン経由の IDE 接続本体。1 インスタンスが同時に持つセッションは 1 つ。
export class DaemonIdeConnection {
  // 【補足】接続中のセッション。null なら未接続。
  private session: DaemonIdeSessionClient | null = null;
  // 【補足】イベントストリームを止めるための AbortController。abort() するとイベントポンプが終了する
  // （Java の Future.cancel / 割り込みに近い、協調的なキャンセルの仕組み）。
  private eventController: AbortController | null = null;
  // 【補足】イベントポンプ（pumpEvents）の実行中 Promise。切断時に終了を待つために保持する。
  private eventPump: Promise<void> | null = null;
  // Authoritative replay cursor for IDE processing. It may intentionally lag
  // behind the SDK cursor when permission responses fail, preserving replay.
  //
  // 日本語
  // IDE 側の処理における、正となる再送（replay）カーソル。許可要求への回答が失敗したときは、
  // 再送を可能にしておくため、SDK 側のカーソルより意図的に遅れていることがある。
  // 【補足】つまり「IDE が処理を完了した最後のイベント ID」。再接続時はここから再開するので、
  // 処理しきれなかった許可要求は再度届く。
  private lastSeenEventId: number | undefined;
  // 【補足】実行中の connect 処理。同時に connect が呼ばれても 1 つずつ順に処理するために使う。
  private connectPromise: Promise<void> | null = null;
  // 【補足】イベントポンプの世代番号。再接続のたびに増やし、古いポンプが新しいポンプの状態を消さないようにする。
  private pumpGeneration = 0;

  // 【補足】以下は上位層が上書きして使うコールバック（既定は何もしない／キャンセル扱い）。
  // AcpConnection と同じ名前・シグネチャにしてある。
  // - onSessionUpdate: エージェントのストリーミング出力・ツール呼び出し状況などの通知
  // - onPermissionRequest: ツール実行の許可要求。ユーザーが選んだ optionId を返す
  // - onAskUserQuestion: エージェントからユーザーへの質問（ask_user_question ツール）
  // - onEndTurn: 1 ターン終了 / onDisconnected: セッション切断
  onSessionUpdate: (data: SessionNotification) => void = () => {};
  onPermissionRequest: (data: RequestPermissionRequest) => Promise<{
    optionId?: string;
  }> = () => Promise.resolve({ optionId: 'cancel' });
  onAskUserQuestion: (data: AskUserQuestionRequest) => Promise<{
    optionId: string;
    answers?: Record<string, string>;
  }> = () => Promise.resolve({ optionId: 'cancel' });
  onEndTurn: (reason?: string) => void = () => {};
  onDisconnected: (code: number | null, signal: string | null) => void =
    () => {};

  // 【補足】デーモンのセッションに接続する。手順:
  // 1. 実行中の connect があれば終わるまで待つ（while で、待っている間に別の connect が入っても順番を守る）
  // 2. connectInternal を実行し、その Promise を connectPromise に記録
  // 3. 終わったら（成功でも失敗でも）自分の Promise が残っていればクリアする
  async connect(options: DaemonIdeConnectionOptions): Promise<void> {
    while (this.connectPromise) {
      try {
        await this.connectPromise;
      } catch (previousError) {
        // Let this connect attempt proceed with its own options after the
        // in-flight attempt reports its failure to its caller.
        //
        // 日本語
        // 実行中だった接続試行の失敗はその呼び出し元に伝わるので、
        // こちらの試行は自分のオプションでそのまま続行する。
        logger.debug('[DaemonIdeConnection] Previous connect failed:', {
          error: toSafeErrorMessage(previousError),
        });
      }
    }

    const connectPromise = this.connectInternal(options);
    this.connectPromise = connectPromise;
    try {
      await connectPromise;
    } finally {
      if (this.connectPromise === connectPromise) {
        this.connectPromise = null;
      }
    }
  }

  // 【補足】実際の接続処理。既存セッションがあれば切断 → ファクトリーでセッションを作成 →
  // 再開位置（lastSeenEventId）を決定 → 新しい世代番号でイベントポンプを開始する。
  // イベントポンプは await せずに走らせっぱなしにする（バックグラウンドでイベントを受け続けるため）。
  private async connectInternal(
    options: DaemonIdeConnectionOptions,
  ): Promise<void> {
    if (this.session) {
      await this.disconnect();
    }

    const factory = options.sessionFactory ?? createSdkDaemonSessionFactory();
    this.session = await factory({
      baseUrl: validateDaemonBaseUrl(options.baseUrl),
      token: options.token,
      workspaceCwd: options.workspaceCwd,
      modelServiceId: options.modelServiceId,
      lastEventId: options.lastEventId,
    });
    this.lastSeenEventId = options.lastEventId ?? this.session.lastEventId;

    this.eventController = new AbortController();
    const generation = ++this.pumpGeneration;
    this.eventPump = this.pumpEvents(
      this.session,
      this.eventController.signal,
      generation,
    );
  }

  // 【補足】プロンプトを送り、ターンが終わるまで待つ。エージェントの応答本文はこの戻り値ではなく、
  // 並行して動くイベントポンプ経由で onSessionUpdate に逐次届く。
  // options.submittedPrompt があれば、`_meta['qwen.submittedPrompt']` としてユーザーが実際に入力した文を添える。
  // （`...(条件 && {...})` は、条件が偽なら何も展開しないスプレッド構文の定番パターン）
  // 中断（AbortError）以外の失敗では onEndTurn('error') を呼んでから例外を投げ直す。
  async sendPrompt(
    prompt: string | ContentBlock[],
    options?: PromptSubmissionOptions,
  ): Promise<DaemonIdePromptResult> {
    const session = this.ensureSession();
    const promptBlocks = normalizePrompt(prompt);
    logger.debug('[DaemonIdeConnection] Sending prompt:', {
      sessionId: session.sessionId,
    });
    try {
      const response = await session.prompt(
        {
          prompt: promptBlocks,
          ...(options?.submittedPrompt !== undefined && {
            _meta: { 'qwen.submittedPrompt': options.submittedPrompt },
          }),
        },
        this.eventController?.signal,
      );
      logger.debug('[DaemonIdeConnection] Prompt completed:', {
        sessionId: session.sessionId,
        stopReason: response.stopReason,
      });
      this.onEndTurn(response.stopReason);
      return response;
    } catch (error) {
      logger.warn('[DaemonIdeConnection] Prompt failed:', {
        sessionId: session.sessionId,
        error: toSafeErrorMessage(error),
      });
      if (!isAbortError(error)) {
        this.onEndTurn('error');
      }
      throw error;
    }
  }

  // 【補足】実行中のターンを中断する（ユーザーが停止ボタンを押したとき等）。未接続なら何もしない。
  async cancelSession(): Promise<void> {
    const session = this.session;
    if (!session) {
      logger.debug(
        '[DaemonIdeConnection] cancelSession ignored without active session',
      );
      return;
    }
    await session.cancel();
  }

  async setModel(modelId: string): Promise<DaemonIdeSetModelResult> {
    return await this.ensureSession().setModel(modelId);
  }

  // 【補足】切断する。イベントストリームを abort → ポンプの終了を待つ → 状態をクリア → onDisconnected を通知。
  // 待っている間に別の処理でセッションが入れ替わっていた場合は、新しいセッションを消さない。
  async disconnect(): Promise<void> {
    const session = this.session;
    this.eventController?.abort();
    if (this.eventPump) {
      try {
        await this.eventPump;
      } catch {
        /* pump errors are converted into callbacks */
        // （ポンプ内のエラーはコールバック呼び出しに変換済みなので、ここでは無視する）
      }
    }
    this.eventController = null;
    this.eventPump = null;
    if (session && this.session === session) {
      this.session = null;
      this.onDisconnected(null, 'disconnected');
    }
  }

  // 【補足】以下は状態参照用のゲッター。isConnected と hasActiveSession は、デーモン方式ではどちらも
  // 「セッションがあるか」で同じ意味になる（AcpConnection とインターフェースを揃えるために両方ある）。
  get isConnected(): boolean {
    return this.session !== null;
  }

  get hasActiveSession(): boolean {
    return this.session !== null;
  }

  get currentSessionId(): string | null {
    return this.session?.sessionId ?? null;
  }

  get lastEventId(): number | undefined {
    return this.lastSeenEventId ?? this.session?.lastEventId;
  }

  private ensureSession(): DaemonIdeSessionClient {
    if (!this.session) {
      throw new Error('Not connected to daemon session');
    }
    return this.session;
  }

  // 【補足】イベントポンプ: デーモンのイベントストリームを読み続け、1 件ずつ handleEvent に渡す。
  // 1. lastSeenEventId（なければ SDK 側の値）から再開を指定してストリームを開く
  // 2. 各イベントを処理し、処理が完了扱いなら lastSeenEventId を進める
  //    （ハンドラーが false を返した＝許可回答の送信失敗のときは進めず、再接続時に再送させる）
  // 3. ストリームが正常に終わったら 'stream_ended'、異常終了なら 'daemon_error' としてセッションを破棄
  //    （自分で abort した場合はどちらもしない）
  private async pumpEvents(
    session: DaemonIdeSessionClient,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    try {
      const resumeId = this.lastSeenEventId ?? session.lastEventId;
      for await (const event of session.events({
        signal,
        lastEventId: resumeId,
        resume: true,
      })) {
        let shouldAdvanceLastSeenEventId = true;
        try {
          shouldAdvanceLastSeenEventId = await this.handleEvent(event, signal);
        } catch (error) {
          logger.warn('[DaemonIdeConnection] Event handler failed:', {
            sessionId: session.sessionId,
            eventType: event.type,
            eventId: event.id,
            error: toSafeErrorMessage(error),
          });
        } finally {
          if (shouldAdvanceLastSeenEventId && event.id !== undefined) {
            this.lastSeenEventId = event.id;
          }
        }
      }
      if (!signal.aborted) {
        this.clearCurrentSession(session, 'stream_ended');
      }
    } catch (error) {
      if (!signal.aborted) {
        logger.warn(
          '[DaemonIdeConnection] Event stream failed:',
          toSafeErrorMessage(error),
        );
        logger.debug('[DaemonIdeConnection] Event stream session:', {
          sessionId: session.sessionId,
        });
        this.eventController?.abort();
        this.clearCurrentSession(session, 'daemon_error');
      }
    } finally {
      // A disconnect callback may synchronously reconnect before the old pump
      // reaches finally; only the active generation may clear eventPump.
      //
      // 日本語
      // 切断コールバックが、古いポンプがこの finally に到達する前に同期的に再接続することがある。
      // そのため eventPump をクリアしてよいのは、現役の世代のポンプだけ。
      if (this.pumpGeneration === generation) {
        this.eventPump = null;
      }
    }
  }

  // 【補足】イベントの種類ごとに処理を振り分ける。戻り値は「このイベントを処理済みとして
  // lastSeenEventId を進めてよいか」。未知の種類はログだけ出して処理済み扱いにする。
  private async handleEvent(
    event: DaemonIdeEvent,
    signal: AbortSignal,
  ): Promise<boolean> {
    switch (event.type) {
      case 'session_update':
        this.onSessionUpdate(event.data as SessionNotification);
        return true;
      case 'permission_request':
        return await this.handlePermissionRequest(event.data, signal);
      case 'session_died':
        this.handleSessionDied(event.data);
        return true;
      default:
        logger.debug('[DaemonIdeConnection] Ignoring daemon event:', {
          sessionId: this.session?.sessionId,
          eventType: event.type,
          eventId: event.id,
        });
        return true;
    }
  }

  // 【補足】ツール実行の許可要求を処理する。流れ:
  // 1. データの形を検証（不正なら無視）
  // 2. UI（onPermissionRequest / onAskUserQuestion）でユーザーの回答を得る（切断されたら諦める）
  // 3. 回答を待つ間にセッションが入れ替わっていたら、古い要求への回答は捨てる
  // 4. デーモンへ回答を送る。送信自体が失敗したときだけ false を返し、イベントを再送してもらう
  private async handlePermissionRequest(
    data: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!isPermissionRequestData(data)) {
      logger.warn('[DaemonIdeConnection] Malformed permission request data');
      return true;
    }

    const requestId = data['requestId'];
    const request = data;
    const session = this.session;
    if (!session) {
      logger.warn(
        '[DaemonIdeConnection] Dropping permission request: not connected',
        { requestId },
      );
      return true;
    }
    const response = await this.resolvePermissionResponseUntilAbort(
      request,
      signal,
    );
    if (!response) {
      return true;
    }
    if (this.session !== session) {
      logger.warn(
        '[DaemonIdeConnection] Permission response dropped: session changed',
        {
          requestId,
          originalSessionId: session.sessionId,
          currentSessionId: this.session?.sessionId,
        },
      );
      return true;
    }
    try {
      const accepted = await session.respondToPermission(requestId, response);
      if (!accepted) {
        logger.warn(
          '[DaemonIdeConnection] Permission response rejected by daemon for request:',
          requestId,
        );
        logger.debug('[DaemonIdeConnection] Permission response session:', {
          sessionId: session.sessionId,
        });
      }
      return true;
    } catch (error) {
      logger.warn(
        '[DaemonIdeConnection] Permission response failed:',
        toSafeErrorMessage(error),
      );
      return false;
    }
  }

  // 【補足】ユーザーの回答を待つが、その間に切断（signal の abort）されたら undefined で打ち切る。
  // 回答処理が例外を投げた場合は「キャンセル」として扱う。
  // 仕組み: 「abort イベント」と「回答の Promise」のどちらか早い方で resolve する、手作りの競争（race）。
  // 回答が先に来たら abort リスナーを外してリークを防ぐ。
  private async resolvePermissionResponseUntilAbort(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse | undefined> {
    if (signal.aborted) {
      return undefined;
    }

    const responsePromise = this.resolvePermissionResponse(request).catch(
      (error: unknown) => {
        logger.warn(
          '[DaemonIdeConnection] Permission handler failed:',
          toSafeErrorMessage(error),
        );
        return {
          outcome: { outcome: 'cancelled' },
        } as RequestPermissionResponse;
      },
    );

    return await new Promise<RequestPermissionResponse | undefined>(
      (resolve) => {
        const onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        responsePromise.then((response) => {
          signal.removeEventListener('abort', onAbort);
          resolve(signal.aborted ? undefined : response);
        });
      },
    );
  }

  // 【補足】許可要求を UI に問い合わせ、ACP の RequestPermissionResponse 形式の回答を作る。
  // - ツール種別が 'ask_user_question'（エージェントがユーザーに選択式の質問をするツール）なら
  //   onAskUserQuestion を呼び、選択肢と回答内容（answers）を返す
  // - それ以外は通常の許可ダイアログ（onPermissionRequest）を出す
  // どちらも、キャンセル系の選択や、要求に含まれない optionId が返った場合は 'cancelled' にする
  // （UI 側の不具合で存在しない選択肢を送ってしまうのを防ぐ）。
  private async resolvePermissionResponse(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const rawInput = request.toolCall?.rawInput;
    const toolCallKind = request.toolCall?.kind as string | undefined;
    const isAskUserQuestion =
      toolCallKind === 'ask_user_question' &&
      isRecord(rawInput) &&
      Array.isArray(rawInput['questions']);

    if (isAskUserQuestion) {
      const askResponse = await this.onAskUserQuestion({
        sessionId: request.sessionId,
        questions: rawInput['questions'] as AskUserQuestionRequest['questions'],
        metadata: rawInput['metadata'] as AskUserQuestionRequest['metadata'],
      });
      if (
        !askResponse.optionId ||
        this.isCancelledOption(askResponse.optionId)
      ) {
        return { outcome: { outcome: 'cancelled' } };
      }
      const optionId = this.resolvePermissionOptionId(
        request,
        askResponse.optionId,
      );
      if (!optionId) {
        logger.warn(
          '[DaemonIdeConnection] AskUserQuestion option not advertised; cancelling',
          {
            requestId: (request as { requestId?: string }).requestId,
            optionId: askResponse.optionId,
          },
        );
        return { outcome: { outcome: 'cancelled' } };
      }
      return {
        outcome: {
          outcome: 'selected',
          optionId,
        },
        // Daemon's HTTP permission route preserves top-level passthrough
        // fields and the ACP session consumes `answers` from this position.
        //
        // 日本語
        // デーモンの HTTP の許可回答ルートは、トップレベルの追加フィールドをそのまま中継し、
        // ACP セッションはこの位置にある `answers` を読み取る。
        answers: askResponse.answers,
      } as RequestPermissionResponse;
    }

    const response = await this.onPermissionRequest(request);
    if (!response.optionId || this.isCancelledOption(response.optionId)) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const optionId = this.resolvePermissionOptionId(request, response.optionId);
    if (!optionId) {
      logger.warn(
        '[DaemonIdeConnection] Permission option not advertised; cancelling',
        {
          requestId: (request as { requestId?: string }).requestId,
          optionId: response.optionId,
        },
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    return {
      outcome: {
        outcome: 'selected',
        optionId,
      },
    };
  }

  // 【補足】デーモン側でセッションが終了した（session_died）ことの通知。現在のセッションに対するものなら
  // ストリームを止めてセッションを破棄し、onDisconnected に理由を伝える。別セッション宛てなら無視する。
  private handleSessionDied(data: unknown): void {
    const eventSessionId =
      isRecord(data) && typeof data['sessionId'] === 'string'
        ? data['sessionId']
        : undefined;
    if (!this.session) {
      logger.debug(
        '[DaemonIdeConnection] session_died received with no active session',
        { eventSessionId },
      );
      return;
    }
    if (eventSessionId === undefined) {
      logger.warn('[DaemonIdeConnection] Malformed session_died event');
      return;
    }
    if (eventSessionId !== this.session.sessionId) {
      return;
    }

    const reason =
      isRecord(data) && typeof data['reason'] === 'string'
        ? data['reason']
        : 'session_died';
    logger.debug('[DaemonIdeConnection] Session died:', {
      sessionId: this.session.sessionId,
      reason,
    });
    this.eventController?.abort();
    this.clearCurrentSession(this.session, reason);
  }

  // 【補足】'cancel'、'reject'、'reject_' で始まる optionId は、すべて「キャンセル（実行しない）」として扱う。
  private isCancelledOption(optionId?: string): boolean {
    return (
      optionId === 'cancel' ||
      optionId === 'reject' ||
      (optionId !== undefined && optionId.startsWith('reject_'))
    );
  }

  // 【補足】UI が選んだ optionId が、許可要求で提示された選択肢（request.options）に含まれていればそれを返す。
  // 含まれていなければ undefined（呼び出し側でキャンセル扱い）。
  private resolvePermissionOptionId(
    request: RequestPermissionRequest,
    preferredOptionId?: string,
  ): string | undefined {
    const options = Array.isArray(request.options) ? request.options : [];
    if (!preferredOptionId || options.length === 0) {
      return undefined;
    }

    return options.some((option) => option.optionId === preferredOptionId)
      ? preferredOptionId
      : undefined;
  }

  // 【補足】指定のセッションがまだ現役なら、状態をクリアして onDisconnected(null, reason) を呼ぶ。
  // 既に別のセッションに入れ替わっていれば何もしない（古いイベントで新しい接続を壊さないため）。
  private clearCurrentSession(
    session: DaemonIdeSessionClient,
    reason: string,
  ): void {
    if (this.session !== session) {
      return;
    }
    logger.debug('[DaemonIdeConnection] Clearing session:', {
      sessionId: session.sessionId,
      reason,
    });
    this.eventController = null;
    this.eventPump = null;
    this.session = null;
    this.onDisconnected(null, reason);
  }
}

// 【補足】AbortController による中断で発生するエラー（name が 'AbortError'）かどうか。
// ユーザー操作による中断はエラー扱いしないために使う。
function isAbortError(error: unknown): boolean {
  return isRecord(error) && error['name'] === 'AbortError';
}
