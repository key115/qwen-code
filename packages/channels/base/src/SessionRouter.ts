import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';
import type {
  SessionRotationConfig,
  SessionScope,
  SessionTarget,
} from './types.js';
import type {
  ChannelAgentBridge,
  ChannelAgentBridgeSessionOptions,
} from './ChannelAgentBridge.js';
import { sanitizeLogText } from './sanitize.js';
import { canonicalizeWorkspacePath } from './paths.js';

// 【補足】このファイルの役割: チャット側の宛先（チャネル名・送信者・チャット・スレッド）を
// エージェントセッション ID に対応付ける「ルーター」。受信メッセージごとに resolve() が呼ばれ、
// 既存セッションを返すか、ブリッジ（ChannelAgentBridge: AcpBridge / DaemonChannelBridge）経由で
// セッションを新規作成・再ロードする。対応表は JSON ファイルに永続化し、再起動後に復元できる。
// 主な呼び出し元:
//   - packages/channels/base/src/ChannelBase.ts（コンストラクタで生成、受信処理で resolve()、
//     セッション終了通知で handleSessionDied()）
//   - packages/cli/src/commands/channel/start.ts（qwen channel start で生成し restoreSessions()）
//   - packages/cli/src/commands/channel/daemon-worker.ts（デーモン配下では lazy モードで restoreRoutes()）
//   - packages/channels/base/src/named-session-manager.ts（名前付きタスクセッション用の managed 系 API）
// 主な設計上の論点:
//   - セッションスコープ（user/thread/chat_thread/single）でルーティングキーの粒度が変わる。
//   - 同じキーへの同時リクエストで重複作成しないよう、作成中の Promise（SessionOperation）を共有する。
//   - 非同期処理の途中で dispose/ルート削除が起きた場合に古い結果を採用しないよう、
//     世代番号（lifecycleGeneration）とルートトークンで「まだ有効か」を検査する。
//   - セッション作成/ロード中に「そのセッションが死んだ」通知が来る競合をロードウィンドウで検出する。
//   - ローテーション（一定ターン数/時間でセッションを作り直す）と worktree 分離された managed セッション。

// 【補足】永続化ファイルの 1 エントリ（キーはルーティングキー）。turns/startedAt はローテーション判定用。
interface PersistedEntry {
  sessionId: string;
  target: SessionTarget;
  cwd: string;
  turns?: number;
  startedAt?: number;
  // Present only for managed worktree routes: the generic restore cannot
  // resolve a worktree cwd to its workspace, so cold-start restore must
  // re-attach these through the managed load path with the workspace root.
  // managed な worktree ルートの場合だけ存在する: 汎用の復元処理は worktree の cwd からワークスペースを
  // 解決できないため、コールドスタート時の復元では managed のロード経路でワークスペースルートを使って
  // 再接続する必要がある。
  isolation?: 'worktree';
  workspaceCwd?: string;
}

// 【補足】外から resolve/reject できる Promise（いわゆる Deferred）。復元中のキーを予約するのに使う。
interface SessionReservation {
  promise: Promise<string>;
  resolve: (sessionId: string) => void;
  reject: (error: unknown) => void;
}

// 【補足】あるルーティングキーに対する進行中のセッション作成/ロード処理。
//   promise: 結果のセッション ID。同じキーへの後続リクエストはこれを待つ（重複作成防止）。
//   lifecycleGeneration: 開始時の世代。dispose() で世代が進むと無効扱いになる。
//   routeToken: 開始時のルートトークン。途中でルートが削除/置換されるとトークンが変わり無効扱いになる。
//   invalidationError: 無効化されたときに投げるエラー。
// 【補足】このオブジェクト自体がブリッジへの「バインドトークン」としても渡され、discardSession で
// 対応するバインドだけを解放するのに使われる。
interface SessionOperation {
  promise: Promise<string>;
  target: SessionTarget;
  lifecycleGeneration: number;
  routeToken: object;
  invalidationError?: Error;
}

// 【補足】ロードウィンドウ: セッション作成/ロード中に「死んだ」と通知されたセッション ID を記録する Set。
// 作成直後のセッションがこの Set に入っていれば、作成完了前に死んだと判断して使わない。
type SessionLoadWindow = Set<string>;
interface ResolveOptions {
  routingThreadId?: string;
  routeKey?: string;
  holdForTurn?: boolean;
}

// 【補足】'eager': ルートに登録されたセッションは常に生存とみなす（従来の ACP 子プロセス方式）。
// 'lazy': 再起動後はルートだけを復元し、実際に使われたときにセッションをロードする（デーモン方式）。
export type SessionRecoveryMode = 'eager' | 'lazy';
export type ManagedSessionIsolation = 'shared' | 'worktree';

/**
 * Read the daemon's typed error code off a `DaemonHttpError` (matched by
 * shape: channels/base keeps no SDK dependency), walking `cause` chains so
 * callers that wrap errors (the named-session manager) stay transparent.
 *
 * 日本語
 * `DaemonHttpError` からデーモンの型付きエラーコードを読み取る（channels/base は SDK に依存しないため、
 * クラスではなく形（shape）で照合する）。`cause` の連鎖をたどるので、エラーをラップする呼び出し元
 * （named-session manager）があっても透過的に読める。
 *
 * 【補足】409（Conflict）の応答ボディの `code` だけを対象にする。循環参照で無限ループしないよう
 * 最大 5 段までたどる。呼び出し元: ChannelBase.ts のエラー処理。
 */
export function readDaemonHttpErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (
      (typeof current !== 'object' && typeof current !== 'function') ||
      current === null
    ) {
      return undefined;
    }
    const record = current as Record<string, unknown>;
    if (record['name'] === 'DaemonHttpError' && record['status'] === 409) {
      const body = record['body'];
      if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
        const code = (body as Record<string, unknown>)['code'];
        if (typeof code === 'string' && code.length > 0) return code;
      }
    }
    current = record['cause'];
  }
  return undefined;
}

/**
 * The replacement session id from a `409 worktree_session_superseded`
 * daemon response, when the error carries one.
 *
 * 日本語
 * デーモンの `409 worktree_session_superseded` 応答に含まれる、置き換え先セッション ID（エラーが持っていれば）。
 * 【補足】worktree のリセットでセッションが新しいものに置き換えられた（superseded）場合に返される。
 * loadManagedSession() のリダイレクト処理で使う。
 */
export function readSupersededReplacementId(
  error: unknown,
): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (
      (typeof current !== 'object' && typeof current !== 'function') ||
      current === null
    ) {
      return undefined;
    }
    const record = current as Record<string, unknown>;
    if (record['name'] === 'DaemonHttpError' && record['status'] === 409) {
      const body = record['body'];
      if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
        const typedBody = body as Record<string, unknown>;
        if (typedBody['code'] !== 'worktree_session_superseded') {
          return undefined;
        }
        const replacement = typedBody['replacementSessionId'];
        return typeof replacement === 'string' && replacement.length > 0
          ? replacement
          : undefined;
      }
    }
    current = record['cause'];
  }
  return undefined;
}

// 【補足】ルーターのオプション。recoveryMode は既定 'eager'。
export interface SessionRouterOptions {
  recoveryMode?: SessionRecoveryMode;
}

/**
 * The routing key a `single` scope builds for a channel: one context shared by
 * every group and every direct message. Exported so consumers that reason about
 * persisted keys (a channel's legacy-route purge, for one) name the same string
 * the router does instead of re-deriving it.
 *
 * 日本語
 * `single` スコープがチャネルに対して作るルーティングキー: すべてのグループとすべてのダイレクトメッセージで
 * 1 つのコンテキストを共有する。永続化されたキーを扱う利用側（例えばチャネルの旧ルート削除処理）が、
 * 自前で導出し直すのではなくルーターと同じ文字列を使えるように export している。
 */
export function singleScopeRoutingKey(channelName: string): string {
  return `${channelName}:__single__`;
}

/**
 * The persisted form of a message route's routing key. A per-message route
 * (`resolve` with `routeKey`) wraps its chat-level key in a fixed two-element
 * tuple so a message route can never collide with a chat route; the wrap and
 * the unwrap below are the only two places that shape is encoded.
 *
 * 日本語
 * メッセージルートのルーティングキーの永続化形式。メッセージ単位のルート（`routeKey` 付きの `resolve`）は、
 * チャット単位のキーを固定の 2 要素タプルで包むので、メッセージルートがチャットルートと衝突することはない。
 * この形を知っているのは、下の wrap と unwrap の 2 か所だけ。
 * 【補足】例: `JSON.stringify(['dingtalk:u1:c1', 'route-a'])` → `["dingtalk:u1:c1","route-a"]`
 */
export function wrapMessageRoutingKey(
  baseKey: string,
  routeKey: string,
): string {
  return JSON.stringify([baseKey, routeKey]);
}

/**
 * The chat-level key inside a routing key, for a caller that was handed keys
 * from the router without their shape (the purge's orphan predicates). A
 * channel name may legitimately start with `[`, so an unparsable or
 * non-wrapper `[` string is returned unchanged rather than discarded: every
 * purging caller must fail toward inspecting the route, never toward skipping
 * one it cannot classify.
 *
 * 日本語
 * ルーティングキーの中にあるチャット単位のキー。キーの形を知らずにルーターからキーを受け取った呼び出し元
 * （削除処理の孤児判定）向け。チャネル名が `[` で始まることも正当にありうるので、パースできない、または
 * ラッパー形式でない `[` 始まりの文字列は捨てずにそのまま返す: 削除処理を行う呼び出し元は、分類できない
 * ルートを読み飛ばす方向ではなく、必ず調べる方向に倒れなければならない。
 */
export function unwrapMessageRoutingKey(key: string): string {
  if (!key.startsWith('[')) return key;
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string'
    ) {
      return parsed[0];
    }
  } catch {
    // Fall through: treat it as a base key that merely starts with '['.
    // 下に抜ける: たまたま '[' で始まるだけの基本キーとして扱う。
  }
  return key;
}

export class SessionRouter {
  // 【補足】中核となる対応表。toSession はキー→セッション、それ以外はセッション ID をキーにした付随情報。
  private toSession: Map<string, string> = new Map(); // routing key → session ID （ルーティングキー → セッション ID）
  private toTarget: Map<string, SessionTarget> = new Map(); // session ID → target （セッション ID → 返信先）
  private toCwd: Map<string, string> = new Map(); // session ID → cwd （セッション ID → 作業ディレクトリ）
  private toTurns = new Map<string, number>();
  private toStartedAt = new Map<string, number>();
  // 【補足】ルーティングのリース数: ターン処理中のセッションをローテーションで差し替えないための参照カウント。
  private routingLeases = new Map<string, number>();
  private channelRotations = new Map<string, SessionRotationConfig>();
  private rotationActivity = new Map<string, (sessionId: string) => boolean>();
  private rotationListeners = new Map<
    string,
    (sessionId: string, target: SessionTarget) => void
  >();
  private toManagedMeta: Map<
    string,
    { isolation: 'worktree'; workspaceCwd: string }
  > = new Map();
  // 【補足】creatingSessions: キー → 進行中の作成/ロード処理。liveSessionIds: lazy モードで実際にロード済みの ID。
  // staleBridgeBindings: worktree リセット失敗でブリッジ側にバインドが残っている ID。
  // routeTokens: キーごとの現在のトークン（同一性比較用の空オブジェクト）。
  private creatingSessions: Map<string, SessionOperation> = new Map();
  private sessionLoadWindows: Set<SessionLoadWindow> = new Set();
  private readonly liveSessionIds = new Set<string>();
  private readonly staleBridgeBindings = new Set<string>();
  private readonly routeTokens = new Map<string, object>();
  private lifecycleGeneration = 0;

  private bridge: ChannelAgentBridge;
  private defaultCwd: string;
  private defaultScope: SessionScope;
  private channelScopes: Map<string, SessionScope> = new Map();
  private channelApprovalModes: Map<string, string> = new Map();
  private readonly channelsWithoutLoops = new Set<string>();
  private persistPath: string | undefined;
  // 【補足】restoreDepth > 0 の間（復元中）は永続化を保留し、終了後にまとめて書く（persistPending）。
  private restoreDepth = 0;
  private persistPending = false;
  private readonly recoveryMode: SessionRecoveryMode;

  constructor(
    bridge: ChannelAgentBridge,
    defaultCwd: string,
    scope: SessionScope = 'user',
    persistPath?: string,
    options: SessionRouterOptions = {},
  ) {
    this.bridge = bridge;
    this.defaultCwd = defaultCwd;
    this.defaultScope = scope;
    this.persistPath = persistPath;
    this.recoveryMode = options.recoveryMode ?? 'eager';
  }

  /** Replace the bridge instance (used after crash recovery restart). （ブリッジのインスタンスを差し替える。クラッシュ復旧で再起動した後に使う） */
  setBridge(bridge: ChannelAgentBridge): void {
    this.bridge = bridge;
    this.liveSessionIds.clear();
    this.routingLeases.clear();
    this.staleBridgeBindings.clear();
  }

  /** Set scope override for a specific channel. （特定チャネルのスコープを上書き設定する） */
  setChannelScope(channelName: string, scope: SessionScope): void {
    this.channelScopes.set(channelName, scope);
  }

  // 【補足】チャネルのローテーション設定。maxTurns（ターン数上限）/ maxAgeHours（経過時間上限）の
  // どちらかが正の有効値ならセッションを定期的に作り直す。どちらも無効なら設定を削除する。
  setChannelRotation(
    channelName: string,
    rotation: SessionRotationConfig | undefined,
  ): void {
    const maxTurns =
      Number.isSafeInteger(rotation?.maxTurns) && (rotation?.maxTurns ?? 0) > 0
        ? rotation?.maxTurns
        : undefined;
    const maxAgeHours =
      typeof rotation?.maxAgeHours === 'number' &&
      Number.isFinite(rotation.maxAgeHours) &&
      rotation.maxAgeHours > 0
        ? rotation.maxAgeHours
        : undefined;
    if (maxTurns === undefined && maxAgeHours === undefined) {
      this.channelRotations.delete(channelName);
      this.rotationActivity.delete(channelName);
      this.rotationListeners.delete(channelName);
    } else {
      this.channelRotations.set(channelName, { maxTurns, maxAgeHours });
    }
  }

  // 【補足】ActivityChecker: セッションが処理中なら true を返し、その間はローテーションしない。
  // RotationListener: ローテーションで古いセッションを外すときに呼ばれる後片付け用コールバック。
  setRotationActivityChecker(
    channelName: string,
    checker: (sessionId: string) => boolean,
  ): void {
    this.rotationActivity.set(channelName, checker);
  }

  setRotationListener(
    channelName: string,
    listener: (sessionId: string, target: SessionTarget) => void,
  ): void {
    this.rotationListeners.set(channelName, listener);
  }

  // 【補足】resolve(..., { holdForTurn: true }) で取ったリースを、ターン終了時に ChannelBase が返却する。
  releaseRoutingLease(sessionId: string): void {
    const count = this.routingLeases.get(sessionId);
    if (count === undefined) return;
    if (count <= 1) this.routingLeases.delete(sessionId);
    else this.routingLeases.set(sessionId, count - 1);
  }

  // 【補足】ターン数上限または経過時間上限に達していればローテーション対象。
  private shouldRotate(channelName: string, sessionId: string): boolean {
    const rotation = this.channelRotations.get(channelName);
    if (!rotation) return false;
    const startedAt = this.toStartedAt.get(sessionId);
    return (
      (rotation.maxTurns !== undefined &&
        (this.toTurns.get(sessionId) ?? 0) >= rotation.maxTurns) ||
      (rotation.maxAgeHours !== undefined &&
        startedAt !== undefined &&
        Date.now() - startedAt >= rotation.maxAgeHours * 60 * 60 * 1000)
    );
  }

  // 【補足】ルーティング 1 回分の利用を記録する（ローテーション設定がある場合のみ）。ターン数を加算し、
  // 初回利用時刻を記録して永続化する。holdForTurn ならリースも取る。
  private recordRoutedUse(
    channelName: string,
    sessionId: string,
    holdForTurn: boolean | undefined,
  ): void {
    const rotation = this.channelRotations.get(channelName);
    if (!rotation) return;
    if (holdForTurn) {
      this.routingLeases.set(
        sessionId,
        (this.routingLeases.get(sessionId) ?? 0) + 1,
      );
    }
    let changed = false;
    if (
      rotation.maxAgeHours !== undefined &&
      !this.toStartedAt.has(sessionId)
    ) {
      this.toStartedAt.set(sessionId, Date.now());
      changed = true;
    }
    if (rotation.maxTurns !== undefined) {
      this.toTurns.set(sessionId, (this.toTurns.get(sessionId) ?? 0) + 1);
      changed = true;
    }
    if (changed) {
      if (this.restoreDepth > 0) this.persistPending = true;
      else this.persist();
    }
  }

  private rotateRoute(
    key: string,
    sessionId: string,
    channelName: string,
    target: SessionTarget,
  ): void {
    try {
      this.rotationListeners.get(channelName)?.(sessionId, target);
    } catch (error) {
      process.stderr.write(
        `[SessionRouter] Rotation cleanup failed for ${sanitizeLogText(sessionId, 128)}: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 512)}\n`,
      );
    }
    this.deleteByKey(key);
    this.persist();
  }

  setChannelApprovalMode(
    channelName: string,
    approvalMode: string | undefined,
  ): void {
    if (approvalMode) {
      this.channelApprovalModes.set(channelName, approvalMode);
    } else {
      this.channelApprovalModes.delete(channelName);
    }
  }

  setChannelLoopsEnabled(channelName: string, enabled: boolean): void {
    if (enabled) {
      this.channelsWithoutLoops.delete(channelName);
    } else {
      this.channelsWithoutLoops.add(channelName);
    }
  }

  // 【補足】スコープに応じてルーティングキーを作る。どの会話を同じセッションに束ねるかがここで決まる。
  //   'user'（既定）: チャネル:送信者:チャット — 同じチャットでも人ごとに別セッション
  //   'thread': チャネル:スレッド（無ければチャット）— スレッド単位で共有
  //   'chat_thread': チャネル:チャット[:スレッド] — チャット内のスレッドごと
  //   'single': チャネルで 1 つだけ
  // routeKey があればさらにメッセージルート単位に分割する（wrapMessageRoutingKey）。
  private routingKey(
    channelName: string,
    senderId: string,
    chatId: string,
    threadId?: string,
    routeKey?: string,
  ): string {
    if (routeKey !== undefined) {
      return wrapMessageRoutingKey(
        this.routingKey(channelName, senderId, chatId, threadId),
        routeKey,
      );
    }
    const scope = this.channelScopes.get(channelName) || this.defaultScope;
    switch (scope) {
      case 'thread':
        return `${channelName}:${threadId || chatId}`;
      case 'chat_thread':
        return threadId
          ? `${channelName}:${chatId}:${threadId}`
          : `${channelName}:${chatId}`;
      case 'single':
        return singleScopeRoutingKey(channelName);
      case 'user':
      default:
        return `${channelName}:${senderId}:${chatId}`;
    }
  }

  // 【補足】セッション作成/ロード時にブリッジへ渡すオプション（承認モード、ループ機能の無効化、出どころ ID）。
  // `...(cond ? {...} : {})` は条件付きでプロパティを追加する定番の書き方。
  private sessionOptions(
    channelName: string,
  ): ChannelAgentBridgeSessionOptions {
    const approvalMode = this.channelApprovalModes.get(channelName);
    const loopsDisabled = this.channelsWithoutLoops.has(channelName);
    return {
      ...(approvalMode ? { approvalMode } : {}),
      ...(loopsDisabled ? { enableChannelLoops: false } : {}),
      sourceId: channelName,
    };
  }

  // 【補足】受信メッセージの宛先からセッション ID を得る中核メソッド。for(;;) ループの 1 周の流れ:
  //   1. ルーティングキーを計算し、既存セッションを探す。ローテーション条件を満たし、リースも処理中の
  //      作業も無ければ、古いセッションを外して新規作成に回す（retiring）。
  //   2. 既存セッションが生存していれば、それを返す（グループ化の反映と利用記録を行う）。
  //   3. 同じキーで作成中の処理があれば、その結果を待って共有する。待っていた処理が失敗したら
  //      最大 3 回までループをやり直す（無効化によるエラーならそのまま投げる）。
  //   4. どれでもなければ新しい SessionOperation を作って登録し、
  //      ローテーション時: 古いセッションを破棄してから新規作成 / 保存済み ID あり: ロードを試み、
  //      失敗したら新規作成で置き換え / それ以外: 新規作成。
  //   5. 完了後、結果がまだ有効（キーが同じセッションを指している等）か検査してから返す。
  // 【補足】`for (;;)` は Java の `while (true)` と同じ無限ループ。
  async resolve(
    channelName: string,
    senderId: string,
    chatId: string,
    threadId?: string,
    cwd?: string,
    isGroup?: boolean,
    options?: ResolveOptions,
  ): Promise<string> {
    const key = this.routingKey(
      channelName,
      senderId,
      chatId,
      options?.routingThreadId ?? threadId,
      options?.routeKey,
    );
    const input = {
      channelName,
      senderId,
      chatId,
      threadId,
      cwd: cwd || this.defaultCwd,
      isGroup,
      ...(options?.routeKey !== undefined
        ? { messageRoute: options.routeKey }
        : {}),
    };
    let failedWaits = 0;
    for (;;) {
      let existing = this.toSession.get(key);
      let retiring:
        | { sessionId: string; bridge: ChannelAgentBridge }
        | undefined;
      if (
        existing &&
        this.restoreDepth === 0 &&
        !this.creatingSessions.has(key) &&
        !this.toManagedMeta.has(existing) &&
        (this.routingLeases.get(existing) ?? 0) === 0 &&
        !this.rotationActivity.get(channelName)?.(existing) &&
        this.shouldRotate(channelName, existing)
      ) {
        retiring = { sessionId: existing, bridge: this.bridge };
        this.rotateRoute(key, existing, channelName, input);
        existing = undefined;
      }
      if (existing && this.isLive(existing)) {
        this.promoteTargetToGroup(existing, isGroup);
        this.recordRoutedUse(channelName, existing, options?.holdForTurn);
        return existing;
      }

      const creating = this.creatingSessions.get(key);
      if (creating) {
        try {
          const sessionId = await creating.promise;
          try {
            this.assertOperationResultCurrent(key, sessionId, creating);
          } catch (error) {
            this.scheduleDiscardInvalidatedSession(sessionId, creating);
            throw error;
          }
          this.promoteTargetToGroup(sessionId, isGroup);
          this.recordRoutedUse(channelName, sessionId, options?.holdForTurn);
          return sessionId;
        } catch (error) {
          if (creating.invalidationError) {
            throw creating.invalidationError;
          }
          if (this.creatingSessions.get(key) === creating) {
            this.creatingSessions.delete(key);
          }
          this.releaseRouteToken(key, creating);
          failedWaits++;
          if (failedWaits > 3) throw error;
          continue;
        }
      }

      const operation = this.createSessionOperation(
        key,
        {
          channelName: input.channelName,
          senderId: input.senderId,
          chatId: input.chatId,
          threadId: input.threadId,
          isGroup: input.isGroup,
          ...(input.messageRoute !== undefined
            ? { messageRoute: input.messageRoute }
            : {}),
        },
        (currentOperation) =>
          retiring
            ? Promise.resolve(
                retiring.bridge.discardSession?.(retiring.sessionId),
              )
                .catch(() => undefined)
                .then(() =>
                  this.createAndStoreSession(key, input, currentOperation),
                )
            : existing
              ? this.loadOrReplaceSession(
                  key,
                  existing,
                  input,
                  currentOperation,
                )
              : this.createAndStoreSession(key, input, currentOperation),
      );
      this.creatingSessions.set(key, operation);
      try {
        const sessionId = await operation.promise;
        try {
          this.assertOperationResultCurrent(key, sessionId, operation);
        } catch (error) {
          this.scheduleDiscardInvalidatedSession(sessionId, operation);
          throw error;
        }
        this.promoteTargetToGroup(sessionId, isGroup);
        this.recordRoutedUse(channelName, sessionId, options?.holdForTurn);
        return sessionId;
      } finally {
        if (this.creatingSessions.get(key) === operation) {
          this.creatingSessions.delete(key);
        }
        this.releaseRouteToken(key, operation);
      }
    }
  }

  // 【補足】eager モードでは常に生存扱い、lazy モードでは実際にロード済みのものだけ生存扱い。
  private isLive(sessionId: string): boolean {
    return this.recoveryMode === 'eager' || this.liveSessionIds.has(sessionId);
  }

  // 【補足】新しいセッションを作成し、ルート表に登録して永続化する。
  private async createAndStoreSession(
    key: string,
    input: {
      channelName: string;
      senderId: string;
      chatId: string;
      threadId?: string;
      cwd: string;
      isGroup?: boolean;
      messageRoute?: string;
    },
    operation: SessionOperation,
  ): Promise<string> {
    const loadWindow = this.beginSessionLoad();
    try {
      const sessionId = await this.createLiveSession(
        input.cwd,
        loadWindow,
        key,
        this.sessionOptions(input.channelName),
        operation,
      );
      try {
        this.assertOperationCurrent(operation);
      } catch (error) {
        this.scheduleDiscardInvalidatedSession(sessionId, operation);
        throw error;
      }
      this.toSession.set(key, sessionId);
      this.toTarget.set(sessionId, {
        channelName: input.channelName,
        senderId: input.senderId,
        chatId: input.chatId,
        threadId: input.threadId,
        isGroup: input.isGroup,
        ...(input.messageRoute !== undefined
          ? { messageRoute: input.messageRoute }
          : {}),
      });
      this.toCwd.set(sessionId, input.cwd);
      this.liveSessionIds.add(sessionId);
      this.persist();
      return sessionId;
    } finally {
      this.endSessionLoad(loadWindow);
    }
  }

  // 【補足】保存済みセッション ID をブリッジでロード（再接続）する。ブリッジが別 ID を返した場合は
  // 付随情報を新 ID に引き継いで差し替える。ロードに失敗したら新しいセッションを作って置き換え、
  // それも失敗したら作成エラーを投げる。
  private async loadOrReplaceSession(
    key: string,
    savedSessionId: string,
    input: {
      channelName: string;
      senderId: string;
      chatId: string;
      threadId?: string;
      cwd: string;
      isGroup?: boolean;
      messageRoute?: string;
    },
    operation: SessionOperation,
  ): Promise<string> {
    const savedCwd = this.toCwd.get(savedSessionId) ?? input.cwd;
    const loadWindow = this.beginSessionLoad();
    try {
      try {
        const loadedSessionId = await this.bridge.loadSession(
          savedSessionId,
          savedCwd,
          this.sessionOptions(input.channelName),
          operation,
        );
        try {
          this.assertOperationCurrent(operation);
          if (this.toSession.get(key) !== savedSessionId) {
            this.invalidateOperation(operation);
            this.assertOperationCurrent(operation);
          }
        } catch (error) {
          this.scheduleDiscardInvalidatedSession(loadedSessionId, operation);
          throw error;
        }
        if (
          typeof loadedSessionId !== 'string' ||
          loadedSessionId.length === 0 ||
          loadWindow.delete(loadedSessionId)
        ) {
          throw new Error('Invalid or dead restored session ID');
        }
        if (loadedSessionId !== savedSessionId) {
          const target = this.toTarget.get(savedSessionId);
          const turns = this.toTurns.get(savedSessionId);
          const startedAt = this.toStartedAt.get(savedSessionId);
          this.deleteByKey(key);
          this.toSession.set(key, loadedSessionId);
          if (target) this.toTarget.set(loadedSessionId, target);
          this.toCwd.set(loadedSessionId, savedCwd);
          if (turns !== undefined) this.toTurns.set(loadedSessionId, turns);
          if (startedAt !== undefined)
            this.toStartedAt.set(loadedSessionId, startedAt);
          this.persist();
        }
        this.liveSessionIds.add(loadedSessionId);
        return loadedSessionId;
      } catch (loadError) {
        this.assertOperationCurrent(operation);
        try {
          const replacement = await this.createLiveSession(
            input.cwd,
            loadWindow,
            key,
            this.sessionOptions(input.channelName),
            operation,
          );
          try {
            this.assertOperationCurrent(operation);
          } catch (error) {
            this.scheduleDiscardInvalidatedSession(replacement, operation);
            throw error;
          }
          this.deleteByKey(key);
          this.toSession.set(key, replacement);
          this.toTarget.set(replacement, {
            channelName: input.channelName,
            senderId: input.senderId,
            chatId: input.chatId,
            threadId: input.threadId,
            isGroup: input.isGroup,
            ...(input.messageRoute !== undefined
              ? { messageRoute: input.messageRoute }
              : {}),
          });
          this.toCwd.set(replacement, input.cwd);
          this.liveSessionIds.add(replacement);
          this.persist();
          process.stderr.write(
            `[SessionRouter] Replaced unavailable session ${sanitizeLogText(savedSessionId, 128)} for key ${sanitizeLogText(key, 256)} after load failed: ${sanitizeLogText(loadError instanceof Error ? loadError.message : String(loadError), 512)}\n`,
          );
          return replacement;
        } catch (createError) {
          this.assertOperationCurrent(operation);
          process.stderr.write(
            `[SessionRouter] Failed to load session ${sanitizeLogText(savedSessionId, 128)} for key ${sanitizeLogText(key, 256)} (${sanitizeLogText(loadError instanceof Error ? loadError.message : String(loadError), 512)}) and failed to create a replacement (${sanitizeLogText(createError instanceof Error ? createError.message : String(createError), 512)})\n`,
          );
          throw createError;
        }
      }
    } finally {
      this.endSessionLoad(loadWindow);
    }
  }

  getTarget(sessionId: string): SessionTarget | undefined {
    return this.toTarget.get(sessionId);
  }

  isSessionLive(sessionId: string): boolean {
    return this.toTarget.has(sessionId) && this.isLive(sessionId);
  }

  getSession(
    channelName: string,
    senderId: string,
    chatId: string,
    threadId?: string,
    routeKey?: string,
  ): string | undefined {
    return this.toSession.get(
      this.routingKey(channelName, senderId, chatId, threadId, routeKey),
    );
  }

  hasSession(
    channelName: string,
    senderId: string,
    chatId?: string,
    threadId?: string,
    routeKey?: string,
  ): boolean {
    const scope = this.channelScopes.get(channelName) || this.defaultScope;
    // If chatId is provided, do an exact scoped lookup; otherwise scan for any
    // sender-owned session on this channel. Single scope has no sender-owned
    // no-chat lookup, so callers must pass chatId for an exact single-session
    // check.
    //
    // 日本語
    // chatId があればスコープに沿った厳密な検索を行い、無ければこのチャネル上で送信者が持つセッションを
    // 何か 1 つでも探す。single スコープには「送信者所有・チャット指定なし」の検索が無いので、
    // single セッションを厳密に確認したい呼び出し元は chatId を渡す必要がある。
    if (chatId) {
      return this.toSession.has(
        this.routingKey(channelName, senderId, chatId, threadId, routeKey),
      );
    }
    if (scope === 'single') {
      return false;
    }
    for (const target of this.toTarget.values()) {
      if (target.channelName === channelName && target.senderId === senderId) {
        return true;
      }
    }
    return false;
  }

  getSessionCwd(sessionId: string): string | undefined {
    return this.toCwd.get(sessionId);
  }

  // 【補足】以下の *Managed* 系メソッドは named-session-manager.ts（名前付きタスクセッション）専用。
  // 通常の resolve() と違い、ルーティングキーではなくセッション ID を直接管理し、ワークスペースごと
  // （isolation='worktree' なら git worktree で分離された作業ディレクトリ）にセッションを作る。
  // createManagedSession: 新規作成（最大 2 回試行。作成直後に死んだら作り直す）。worktree の場合は
  // デーモンが正しい worktree を証明（attest）したかを validateManagedSessionIdentity で検証する。
  async createManagedSession(
    target: SessionTarget,
    workspaceCwd: string,
    isolation: ManagedSessionIsolation = 'shared',
  ): Promise<string> {
    const loadWindow = this.beginSessionLoad();
    const lifecycleGeneration = this.lifecycleGeneration;
    const bridge = this.bridge;
    const bindingToken = {};
    try {
      let lastDeadSessionId: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const sessionId = await bridge.newSession(
          workspaceCwd,
          {
            ...this.sessionOptions(target.channelName),
            sourceId: target.channelName,
            ...(isolation === 'worktree' ? { worktree: {} } : {}),
          },
          bindingToken,
        );
        if (
          lifecycleGeneration !== this.lifecycleGeneration ||
          bridge !== this.bridge
        ) {
          this.scheduleManagedDiscard(bridge, sessionId, bindingToken);
          throw new Error('Managed session creation was invalidated');
        }
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('Invalid session ID from bridge');
        }
        let sessionCwd: string;
        try {
          sessionCwd = this.validateManagedSessionIdentity(
            bridge,
            sessionId,
            workspaceCwd,
            undefined,
            isolation,
          );
        } catch (error) {
          await bridge
            .discardSession?.(sessionId, bindingToken)
            .catch(() => undefined);
          throw error;
        }
        if (loadWindow.delete(sessionId)) {
          lastDeadSessionId = sessionId;
          await bridge.discardSession?.(sessionId, bindingToken);
          continue;
        }
        this.toTarget.set(sessionId, target);
        this.toCwd.set(sessionId, sessionCwd);
        this.liveSessionIds.add(sessionId);
        return sessionId;
      }
      throw new Error(
        `Managed session ${lastDeadSessionId ?? 'unknown'} died before creation completed`,
      );
    } finally {
      this.endSessionLoad(loadWindow);
    }
  }

  // 【補足】managed セッションをロードする。既に生存していれば身元検証だけ行う。置き換え済み（superseded）
  // エラーなら 1 回だけ置き換え先へリダイレクトしてロードし、ルート表を修復する（2 段以上の連鎖は失敗させる）。
  // 戻り値の loaded は実際にロードしたか、redirectedFrom はリダイレクト元 ID。
  async loadManagedSession(
    sessionId: string,
    target: SessionTarget,
    workspaceCwd: string,
    expectedCwd: string = workspaceCwd,
    isolation: ManagedSessionIsolation = 'shared',
    allowSupersededRedirect = true,
  ): Promise<{
    loaded: boolean;
    sessionId: string;
    redirectedFrom?: string;
  }> {
    if (this.liveSessionIds.has(sessionId)) {
      const actualCwd = this.validateManagedSessionIdentity(
        this.bridge,
        sessionId,
        workspaceCwd,
        expectedCwd,
        isolation,
      );
      this.toTarget.set(sessionId, target);
      this.toCwd.set(sessionId, actualCwd);
      return { loaded: false, sessionId };
    }

    const loadWindow = this.beginSessionLoad();
    const lifecycleGeneration = this.lifecycleGeneration;
    const bridge = this.bridge;
    const bindingToken = {};
    let loadedSessionId: string | undefined;
    try {
      if (this.staleBridgeBindings.delete(sessionId)) {
        // A failed worktree reset left the bridge holding a client for this id.
        // Attaching over that binding reports the session as replaced, which
        // aborts this very load, so release it first. Tokenless: the surviving
        // binding carries the previous load's token.
        // worktree リセットの失敗で、ブリッジがこの ID のクライアントを保持したままになっている。
        // そのバインドの上に接続するとセッションが置き換えられたと報告され、このロード自体が中止されるので、
        // 先に解放する。トークンなしで行う: 残っているバインドは前回ロード時のトークンを持っているため。
        await bridge.discardSession?.(sessionId).catch(() => undefined);
      }
      loadedSessionId = await bridge.loadSession(
        sessionId,
        workspaceCwd,
        this.sessionOptions(target.channelName),
        bindingToken,
      );
      if (
        lifecycleGeneration !== this.lifecycleGeneration ||
        bridge !== this.bridge
      ) {
        this.scheduleManagedDiscard(bridge, loadedSessionId, bindingToken);
        loadedSessionId = undefined;
        throw new Error('Managed session load was invalidated');
      }
      if (loadedSessionId !== sessionId) {
        const unexpectedSessionId = loadedSessionId;
        await bridge.discardSession?.(unexpectedSessionId, bindingToken);
        loadedSessionId = undefined;
        throw new Error(
          `Bridge returned session ${unexpectedSessionId || 'unknown'} while loading ${sessionId}`,
        );
      }
      if (loadWindow.delete(sessionId)) {
        throw new Error(
          `Managed session ${sessionId} died before loading completed`,
        );
      }
      const actualCwd = this.validateManagedSessionIdentity(
        bridge,
        sessionId,
        workspaceCwd,
        expectedCwd,
        isolation,
      );
      this.toTarget.set(sessionId, target);
      this.toCwd.set(sessionId, actualCwd);
      this.liveSessionIds.add(sessionId);
      return { loaded: true, sessionId };
    } catch (error) {
      if (loadedSessionId) {
        await bridge
          .discardSession?.(loadedSessionId, bindingToken)
          .catch(() => undefined);
        throw error;
      }
      // Superseded redirect: a worktree reset moved this session's checkout
      // ownership to a replacement. Redirect the load once, then heal the
      // route mappings so the stale id is never consulted again. A redirect
      // chain (or a self-redirect) fails closed.
      // 置き換え済みリダイレクト: worktree リセットでこのセッションのチェックアウト所有権が置き換え先へ
      // 移った。ロードを 1 回だけリダイレクトし、その後ルート対応表を修復して古い ID が二度と参照されない
      // ようにする。リダイレクトの連鎖（または自分自身へのリダイレクト）は安全側（失敗）に倒す。
      const replacementId = readSupersededReplacementId(error);
      if (
        allowSupersededRedirect &&
        replacementId !== undefined &&
        replacementId !== sessionId
      ) {
        const redirected = await this.loadManagedSession(
          replacementId,
          target,
          workspaceCwd,
          expectedCwd,
          isolation,
          false,
        );
        this.healSupersededRoute(sessionId, redirected.sessionId);
        return {
          loaded: redirected.loaded,
          sessionId: redirected.sessionId,
          redirectedFrom: sessionId,
        };
      }
      throw error;
    } finally {
      this.endSessionLoad(loadWindow);
    }
  }

  /**
   * Remap every route that still points at a superseded session to its
   * replacement, and drop the superseded id's bookkeeping. The manager's
   * own task registry heals separately (it owns the task-name mapping).
   *
   * 日本語
   * 置き換え済みセッションをまだ指しているすべてのルートを置き換え先に付け替え、置き換え済み ID の
   * 管理情報を捨てる。マネージャー自身のタスク登録簿は別途修復される（タスク名の対応はマネージャーが持つ）。
   */
  private healSupersededRoute(
    oldSessionId: string,
    newSessionId: string,
  ): void {
    let changed = false;
    for (const [key, mappedSessionId] of this.toSession) {
      if (mappedSessionId !== oldSessionId) continue;
      this.invalidateRouteOperation(key);
      this.toSession.set(key, newSessionId);
      changed = true;
    }
    changed = this.toTarget.delete(oldSessionId) || changed;
    changed = this.toCwd.delete(oldSessionId) || changed;
    const managedMeta = this.toManagedMeta.get(oldSessionId);
    if (managedMeta !== undefined) {
      // The replacement owns the same worktree, so the route's restore
      // metadata follows it.
      // 置き換え先は同じ worktree を所有するので、ルートの復元用メタデータも引き継ぐ。
      this.toManagedMeta.set(newSessionId, managedMeta);
      this.toManagedMeta.delete(oldSessionId);
      changed = true;
    }
    this.liveSessionIds.delete(oldSessionId);
    this.staleBridgeBindings.delete(oldSessionId);
    if (changed) this.persist();
  }

  /**
   * Worktree reset: transfer the task session's checkout ownership to a
   * fresh replacement session on the daemon, validate the replacement's
   * attestation, and route it. The task registry itself is swapped by the
   * named-session manager (it owns the task-name mapping); this call only
   * wires the router's session bookkeeping.
   *
   * A failure past the daemon's marker flip rolls nothing back: the
   * registry keeps pointing at the old id, and the next selection's load
   * heals it through the superseded redirect — the failed reset drops the
   * old id from the live set so that load consults the daemon again.
   *
   * 日本語
   * worktree リセット: タスクセッションのチェックアウト所有権を、デーモン上の新しい置き換えセッションへ
   * 移し、置き換え先の証明（attestation）を検証してルーティングする。タスク登録簿そのものの差し替えは
   * named-session manager が行う（タスク名の対応を持っているため）。この呼び出しはルーター側の
   * セッション管理情報をつなぎ直すだけ。
   *
   * デーモン側のマーカー切り替え後に失敗しても何も巻き戻さない: 登録簿は古い ID を指したままで、
   * 次の選択時のロードが置き換え済みリダイレクトで修復する。そのため、失敗したリセットは古い ID を
   * 生存集合から外し、そのロードがデーモンに再確認するようにする。
   */
  async replaceManagedWorktreeSession(
    sessionId: string,
    target: SessionTarget,
    workspaceCwd: string,
    expectedCwd: string,
    beforeForget?: () => void,
  ): Promise<string> {
    const bridge = this.bridge;
    if (!bridge.resetWorktreeSession) {
      throw new Error('Worktree reset is not supported by this bridge');
    }
    const loadWindow = this.beginSessionLoad();
    const lifecycleGeneration = this.lifecycleGeneration;
    const bindingToken = {};
    let replacementId: string | undefined;
    try {
      replacementId = await bridge.resetWorktreeSession(
        sessionId,
        workspaceCwd,
        this.sessionOptions(target.channelName),
        bindingToken,
      );
      if (
        lifecycleGeneration !== this.lifecycleGeneration ||
        bridge !== this.bridge
      ) {
        this.scheduleManagedDiscard(bridge, replacementId, bindingToken);
        throw new Error('Managed session reset was invalidated');
      }
      if (typeof replacementId !== 'string' || replacementId.length === 0) {
        throw new Error('Invalid session ID from bridge');
      }
      if (loadWindow.delete(replacementId)) {
        await bridge.discardSession?.(replacementId, bindingToken);
        throw new Error(
          `Managed session ${replacementId} died before reset completed`,
        );
      }
      const actualCwd = this.validateManagedSessionIdentity(
        bridge,
        replacementId,
        workspaceCwd,
        expectedCwd,
        'worktree',
      );
      this.toTarget.set(replacementId, target);
      this.toCwd.set(replacementId, actualCwd);
      this.liveSessionIds.add(replacementId);
      beforeForget?.();
      this.forgetManagedSession(sessionId);
      return replacementId;
    } catch (error) {
      if (replacementId !== undefined) {
        await bridge
          .discardSession?.(replacementId, bindingToken)
          .catch(() => undefined);
      }
      // A failure past the daemon's marker flip leaves this session superseded
      // server-side with no eviction event to tell us. While the id stays live
      // the next load short-circuits and never consults the daemon, so the
      // superseded redirect can never heal it. Drop only the live flag: the
      // route mappings stay, so a pre-flip failure re-loads this id. The bridge
      // keeps holding its client either way, so record the id — the re-load has
      // to release that binding before attaching, and attaching over it would
      // report the session as replaced and abort the load that recovers it.
      // デーモン側のマーカー切り替え後に失敗すると、このセッションはサーバー側で置き換え済みになるが、
      // それを知らせる退去イベントは来ない。ID が生存扱いのままだと次のロードが近道してデーモンに問い合わせず、
      // 置き換え済みリダイレクトで修復される機会が永遠に来ない。そこで生存フラグだけを落とす: ルート対応表は
      // 残すので、切り替え前の失敗ならこの ID が再ロードされる。どちらの場合もブリッジはクライアントを
      // 保持し続けるので、ID を記録しておく — 再ロードは接続前にそのバインドを解放する必要があり、
      // その上に接続すると置き換えと報告されて、回復のためのロード自体が中止されてしまう。
      this.staleBridgeBindings.add(sessionId);
      this.liveSessionIds.delete(sessionId);
      throw error;
    } finally {
      this.endSessionLoad(loadWindow);
    }
  }

  // 【補足】worktree 分離セッションの身元検証。デーモンのセッション一覧から該当セッションを探し、
  // ワークスペースが一致する / worktree が永続化済み（persisted-v1）/ worktree パスが絶対パスで
  // ワークスペースそのものではない / 期待した cwd と一致する、をすべて満たすときだけ worktree パスを返す。
  // 満たさなければ例外（別ディレクトリで作業してしまう事故を防ぐ安全策）。'shared' は検証不要。
  private validateManagedSessionIdentity(
    bridge: ChannelAgentBridge,
    sessionId: string,
    workspaceCwd: string,
    expectedCwd: string | undefined,
    isolation: ManagedSessionIsolation,
  ): string {
    if (isolation === 'shared') {
      return workspaceCwd;
    }
    const info = bridge
      .listSessions?.()
      .find((candidate) => candidate.sessionId === sessionId);
    const canonicalWorkspace = canonicalizeWorkspacePath(workspaceCwd);
    const canonicalWorktree = info?.worktree
      ? canonicalizeWorkspacePath(info.worktree.path)
      : undefined;
    if (
      !info ||
      canonicalizeWorkspacePath(info.workspaceCwd) !== canonicalWorkspace ||
      info.worktreeState !== 'persisted-v1' ||
      !info.worktree ||
      !isAbsolute(info.worktree.path) ||
      !canonicalWorktree ||
      canonicalWorktree === canonicalWorkspace ||
      (expectedCwd !== undefined &&
        canonicalWorktree !== canonicalizeWorkspacePath(expectedCwd))
    ) {
      throw new Error(
        `Daemon did not attest the expected worktree for session ${sessionId}`,
      );
    }
    return canonicalWorktree;
  }

  // 【補足】managed セッションを、target から計算したルーティングキーに結び付けて有効化する。
  // worktree の場合は復元用メタデータ（toManagedMeta）も記録し、変化があれば永続化する。
  activateManagedSession(
    sessionId: string,
    target: SessionTarget,
    cwd: string,
    managed?: { isolation: ManagedSessionIsolation; workspaceCwd: string },
  ): void {
    if (managed?.isolation === 'worktree' && !managed.workspaceCwd) {
      throw new Error('A worktree managed session requires its workspace cwd.');
    }
    const previousMeta = this.toManagedMeta.get(sessionId);
    if (managed?.isolation === 'worktree') {
      this.toManagedMeta.set(sessionId, {
        isolation: 'worktree',
        workspaceCwd: managed.workspaceCwd,
      });
    } else {
      this.toManagedMeta.delete(sessionId);
    }
    const metaChanged =
      managed?.isolation === 'worktree'
        ? previousMeta?.workspaceCwd !== managed.workspaceCwd
        : previousMeta !== undefined;
    const key = this.routingKey(
      target.channelName,
      target.senderId,
      target.chatId,
      target.threadId,
    );
    if (this.toSession.get(key) === sessionId) {
      if (metaChanged) this.persist();
      return;
    }
    this.invalidateRouteOperation(key);
    this.toSession.set(key, sessionId);
    this.toTarget.set(sessionId, target);
    this.toCwd.set(sessionId, cwd);
    this.persist();
  }

  // 【補足】managed セッションに関するルートと管理情報をすべて削除する（ブリッジ側には触れない）。
  forgetManagedSession(sessionId: string): void {
    let changed = false;
    for (const [key, mappedSessionId] of this.toSession) {
      if (mappedSessionId !== sessionId) continue;
      this.invalidateRouteOperation(key);
      this.toSession.delete(key);
      changed = true;
    }
    changed = this.toTarget.delete(sessionId) || changed;
    changed = this.toCwd.delete(sessionId) || changed;
    changed = this.toManagedMeta.delete(sessionId) || changed;
    changed = this.liveSessionIds.delete(sessionId) || changed;
    this.toTurns.delete(sessionId);
    this.toStartedAt.delete(sessionId);
    this.routingLeases.delete(sessionId);
    this.staleBridgeBindings.delete(sessionId);
    if (changed) this.persist();
  }

  async detachManagedSession(
    sessionId: string,
    beforeForget?: () => void,
  ): Promise<void> {
    try {
      if (this.bridge.discardSession) {
        // Release regardless of the live flag: a failed worktree reset drops it
        // so the superseded redirect can heal the id, while the bridge keeps
        // holding the client and its event pump. Discarding an id the bridge
        // has no binding for is a no-op.
        // 生存フラグに関係なく解放する: worktree リセットが失敗すると、置き換え済みリダイレクトで ID を
        // 修復できるよう生存フラグは落とされるが、ブリッジはクライアントとイベントポンプを保持し続けている。
        // バインドを持たない ID の破棄は何もしない（no-op）。
        await this.bridge.discardSession(sessionId);
      } else if (this.liveSessionIds.has(sessionId)) {
        throw new Error('Managed session detach is not supported');
      }
      beforeForget?.();
    } finally {
      this.forgetManagedSession(sessionId);
    }
  }

  /**
   * Remove session(s) for the given sender. Returns the removed session IDs.
   *
   * 日本語
   * 指定した送信者のセッションを削除する。削除したセッション ID を返す。
   * 【補足】ChannelBase の /clear（/reset, /new）コマンド処理から呼ばれる。進行中の作成処理も無効化する。
   */
  removeSession(
    channelName: string,
    senderId: string,
    chatId?: string,
    threadId?: string,
    routeKey?: string,
  ): string[] {
    const removedIds: string[] = [];
    const scope = this.channelScopes.get(channelName) || this.defaultScope;
    if (chatId) {
      const key = this.routingKey(
        channelName,
        senderId,
        chatId,
        threadId,
        routeKey,
      );
      this.invalidateRouteOperation(key);
      const sessionId = this.deleteByKey(key);
      if (sessionId) removedIds.push(sessionId);
    } else if (scope === 'single') {
      return removedIds;
    } else {
      // No chatId: remove all sessions for this sender on this channel.
      // chatId なし: このチャネル上のこの送信者のセッションをすべて削除する。
      for (const [k, mappedSessionId] of [...this.toSession.entries()]) {
        const target = this.toTarget.get(mappedSessionId);
        if (
          target?.channelName === channelName &&
          target.senderId === senderId
        ) {
          this.invalidateRouteOperation(k);
          const sessionId = this.deleteByKey(k);
          if (sessionId) removedIds.push(sessionId);
        }
      }
      for (const [key, operation] of [...this.creatingSessions]) {
        if (
          operation.target.channelName === channelName &&
          operation.target.senderId === senderId
        ) {
          this.invalidateRouteOperation(key);
        }
      }
    }
    if (removedIds.length > 0) this.persist();
    return removedIds;
  }

  /** Remove a session mapping by daemon/ACP session ID. （デーモン/ACP のセッション ID でセッション対応を削除する） */
  // 【補足】対応表に無い ID でも、ロード中のウィンドウには記録する（作成途中のセッションが死んだ場合の検出用）。
  removeSessionId(sessionId: string): boolean {
    let removed = false;
    for (const [key, mappedSessionId] of [...this.toSession.entries()]) {
      if (mappedSessionId === sessionId) {
        this.invalidateRouteOperation(key);
        this.toSession.delete(key);
        removed = true;
      }
    }
    if (this.toTarget.delete(sessionId)) {
      removed = true;
    }
    if (this.toCwd.delete(sessionId)) {
      removed = true;
    }
    if (this.toManagedMeta.delete(sessionId)) {
      removed = true;
    }
    this.toTurns.delete(sessionId);
    this.toStartedAt.delete(sessionId);
    this.routingLeases.delete(sessionId);
    this.liveSessionIds.delete(sessionId);
    if (!removed && this.sessionLoadWindows.size > 0) {
      for (const loadWindow of this.sessionLoadWindows) {
        loadWindow.add(sessionId);
      }
    }
    if (removed) {
      this.persist();
    }
    return removed;
  }

  // 【補足】ブリッジから「セッションが終了した」通知を受けたときの処理。eager モードではルートごと削除、
  // lazy モードではルートを残して生存フラグだけ落とす（次のメッセージで再ロードされる）。
  handleSessionDied(sessionId: string): boolean {
    if (this.recoveryMode === 'eager') {
      return this.removeSessionId(sessionId);
    }
    const known = this.toTarget.has(sessionId);
    this.liveSessionIds.delete(sessionId);
    for (const loadWindow of this.sessionLoadWindows) {
      loadWindow.add(sessionId);
    }
    return known;
  }

  private deleteByKey(key: string): string | null {
    const sessionId = this.toSession.get(key);
    if (!sessionId) return null;
    this.toSession.delete(key);
    this.toTarget.delete(sessionId);
    this.toCwd.delete(sessionId);
    this.toManagedMeta.delete(sessionId);
    this.liveSessionIds.delete(sessionId);
    this.toTurns.delete(sessionId);
    this.toStartedAt.delete(sessionId);
    this.routingLeases.delete(sessionId);
    return sessionId;
  }

  // 【補足】一度でもグループとして使われたセッションは isGroup=true に昇格させる（逆方向には戻さない）。
  private promoteTargetToGroup(
    sessionId: string,
    isGroup: boolean | undefined,
  ): void {
    const current = this.toTarget.get(sessionId);
    if (!current) return;
    if (current.isGroup === true || isGroup !== true) return;
    this.toTarget.set(sessionId, { ...current, isGroup: true });
    this.persist();
  }

  /** Get all session entries for crash recovery. （クラッシュ復旧用に全セッションエントリを取得する） */
  getAll(): Array<{ key: string; sessionId: string; target: SessionTarget }> {
    const entries: Array<{
      key: string;
      sessionId: string;
      target: SessionTarget;
    }> = [];
    for (const [key, sessionId] of this.toSession) {
      const target = this.toTarget.get(sessionId);
      if (target) {
        entries.push({ key, sessionId, target });
      }
    }
    return entries;
  }

  // 【補足】lazy モード専用の復元: 永続化ファイルからルート表だけをメモリに戻し、セッションのロードはしない
  // （実際にメッセージが来たときに resolve() → loadOrReplaceSession() でロードされる）。
  // 呼び出し元: packages/cli/src/commands/channel/daemon-worker.ts。
  restoreRoutes(): { restored: number; dropped: number } {
    if (this.recoveryMode !== 'lazy') {
      throw new Error('restoreRoutes requires lazy recovery mode');
    }
    const persisted = this.readPersistedEntries();
    if (!persisted) return { restored: 0, dropped: 0 };
    this.dispose();
    let restored = 0;
    for (const [key, entry] of Object.entries(persisted.entries)) {
      this.toSession.set(key, entry.sessionId);
      this.toTarget.set(entry.sessionId, entry.target);
      this.toCwd.set(entry.sessionId, entry.cwd);
      this.restoreRotationState(entry.sessionId, entry);
      if (entry.isolation === 'worktree' && entry.workspaceCwd !== undefined) {
        this.toManagedMeta.set(entry.sessionId, {
          isolation: 'worktree',
          workspaceCwd: entry.workspaceCwd,
        });
      }
      restored++;
    }
    if (persisted.dropped > 0) this.persist();
    return { restored, dropped: persisted.dropped };
  }

  /**
   * Restore session mappings from a previous bridge.
   * Called after bridge restart — attempts loadSession for each saved mapping.
   * Failed loads are dropped (new session on next message).
   *
   * 日本語
   * 以前のブリッジのセッション対応を復元する。ブリッジ再起動後に呼ばれ、保存された各対応について
   * loadSession を試みる。ロードに失敗したものは捨てる（次のメッセージで新規セッションを作る）。
   * 【補足】eager モードの復元。呼び出し元: packages/cli/src/commands/channel/start.ts、QQChannel.ts。
   */
  async restoreSessions(): Promise<{
    restored: number;
    failed: number;
  }> {
    this.restoreDepth++;
    try {
      return await this.restoreSessionsInner();
    } finally {
      this.restoreDepth--;
      if (this.restoreDepth === 0 && this.persistPending) {
        this.persistPending = false;
        this.persist();
      }
    }
  }

  private async restoreSessionsInner(): Promise<{
    restored: number;
    failed: number;
  }> {
    const persisted = this.readPersistedEntries();
    if (!persisted) return { restored: 0, failed: 0 };
    const entries = persisted.entries;
    const restoreGeneration = this.lifecycleGeneration;

    let restored = 0;
    let failed = 0;
    let changed = persisted.dropped > 0;
    const reservations = new Map<
      string,
      { reservation: SessionReservation; operation: SessionOperation }
    >();

    for (const key of persisted.droppedKeys) {
      this.deleteByKey(key);
    }

    // Reserve every persisted key up front so inbound messages during restart
    // wait for restore instead of returning stale IDs or creating duplicates.
    // 永続化された全キーを最初に予約しておくことで、再起動中に届いた受信メッセージが古い ID を返したり
    // 重複セッションを作ったりせず、復元完了を待つようにする。
    // 【補足】予約は「外から resolve できる Promise」を作成中処理として登録する仕組み。resolve() は
    // creatingSessions にある処理の Promise を待つので、自然に復元の完了を待つことになる。
    for (const key of Object.keys(entries)) {
      this.deleteByKey(key);
      const reservation = this.createSessionReservation();
      reservation.promise.catch(() => undefined);
      const operation = this.createSessionOperation(
        key,
        entries[key]!.target,
        () => reservation.promise,
      );
      operation.promise.catch(() => undefined);
      this.creatingSessions.set(key, operation);
      reservations.set(key, { reservation, operation });
    }

    const loadWindow = this.beginSessionLoad();
    try {
      for (const [key, entry] of Object.entries(entries)) {
        const reserved = reservations.get(key);
        if (!reserved) continue;
        const { reservation, operation } = reserved;
        try {
          this.assertOperationCurrent(operation);
          const options = this.sessionOptions(entry.target.channelName);
          if (
            entry.isolation === 'worktree' &&
            entry.workspaceCwd !== undefined
          ) {
            // The generic restore cannot resolve a persisted worktree cwd
            // (the daemon exact-matches registered workspace roots), so
            // re-attach through the managed path: load by workspace root and
            // re-validate the daemon's worktree attestation. A superseded
            // id redirects to its replacement inside the managed load.
            // Death-during-restore is deliberately not re-checked here the
            // way the generic branch does: the managed load's internal
            // window already covers the load itself, and nothing below
            // yields between its return and the route set, so a death
            // notification cannot interleave (run-to-completion). The next
            // death event lands after routing and is handled normally.
            //
            // 日本語
            // 汎用の復元処理は永続化された worktree の cwd を解決できない（デーモンは登録済みワークスペースの
            // ルートと完全一致でしか照合しない）ので、managed 経路で再接続する: ワークスペースルートでロードし、
            // デーモンの worktree 証明を再検証する。置き換え済みの ID は managed ロード内部で置き換え先へ
            // リダイレクトされる。復元中の死亡は、汎用分岐のようにここで再確認することは意図的にしない:
            // managed ロード内部のウィンドウがロード自体をカバーしており、その戻りからルート設定までの間に
            // 処理を譲る（yield する）箇所が無いので、死亡通知が割り込むことはない（run-to-completion）。
            // 次の死亡イベントはルーティング後に届き、通常どおり処理される。
            // 【補足】run-to-completion: JavaScript のイベントループでは、await しない同期コードの区間は
            // 他のコールバックに割り込まれない。
            const managed = await this.loadManagedSession(
              entry.sessionId,
              entry.target,
              entry.workspaceCwd,
              entry.cwd,
              'worktree',
            );
            try {
              this.assertOperationCurrent(operation);
            } catch (error) {
              // loadManagedSession binds with its own token, so an
              // operation-keyed discard can never match here; release
              // tokenless and roll back the maps the load committed.
              // No persist — the loop's guarded final write owns the file.
              // loadManagedSession は独自のトークンでバインドするので、operation をキーにした破棄では
              // 決して一致しない。トークンなしで解放し、ロードが確定させた対応表を巻き戻す。
              // ここでは永続化しない — ファイルへの書き込みはループ後のガード付き最終書き込みが担う。
              if (![...this.toSession.values()].includes(managed.sessionId)) {
                void this.bridge
                  .discardSession?.(managed.sessionId)
                  .catch(() => undefined);
                this.toTarget.delete(managed.sessionId);
                this.toCwd.delete(managed.sessionId);
                this.toManagedMeta.delete(managed.sessionId);
                this.liveSessionIds.delete(managed.sessionId);
              }
              throw error;
            }
            this.toSession.set(key, managed.sessionId);
            this.restoreRotationState(managed.sessionId, entry);
            this.toManagedMeta.set(managed.sessionId, {
              isolation: 'worktree',
              workspaceCwd: entry.workspaceCwd,
            });
            reservation.resolve(managed.sessionId);
            if (managed.sessionId !== entry.sessionId) {
              changed = true;
            }
            restored++;
            continue;
          }
          const sessionId = await this.bridge.loadSession(
            entry.sessionId,
            entry.cwd,
            options,
            operation,
          );
          try {
            this.assertOperationCurrent(operation);
          } catch (error) {
            this.scheduleDiscardInvalidatedSession(sessionId, operation);
            throw error;
          }
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            throw new Error('Invalid restored session ID');
          }
          if (loadWindow.delete(sessionId)) {
            throw new Error('Restored session died before routing completed');
          }
          this.toSession.set(key, sessionId);
          this.toTarget.set(sessionId, entry.target);
          this.toCwd.set(sessionId, entry.cwd);
          this.liveSessionIds.add(sessionId);
          this.restoreRotationState(sessionId, entry);
          reservation.resolve(sessionId);
          if (sessionId !== entry.sessionId) {
            changed = true;
          }
          restored++;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          process.stderr.write(
            `[SessionRouter] Failed to restore session ${sanitizeLogText(entry.sessionId, 128)} for key ${sanitizeLogText(key, 256)}: ${sanitizeLogText(reason, 512)}\n`,
          );
          reservation.reject(
            new Error('Session restore failed', { cause: err }),
          );
          // Session can't be loaded — will create fresh on next message
          // セッションをロードできない — 次のメッセージで新規作成される
          failed++;
          changed = true;
        } finally {
          if (this.creatingSessions.get(key) === operation) {
            this.creatingSessions.delete(key);
          }
          this.releaseRouteToken(key, operation);
        }
      }
    } finally {
      this.endSessionLoad(loadWindow);
    }

    // Update persist file to only include successfully restored sessions
    // 永続化ファイルを、復元に成功したセッションだけを含むように更新する
    if (changed && restoreGeneration === this.lifecycleGeneration) {
      this.persist();
    }

    return { restored, failed };
  }

  // 【補足】メモリ上の状態をすべて破棄する。世代番号を進めるので、進行中の非同期処理は完了しても
  // assertOperationCurrent() で無効と判定され、結果が採用されない。永続化ファイルは消さない。
  dispose(): void {
    this.lifecycleGeneration++;
    this.persistPending = false;
    for (const operation of this.creatingSessions.values()) {
      this.invalidateOperation(operation);
    }
    this.toSession.clear();
    this.toTarget.clear();
    this.toCwd.clear();
    this.toTurns.clear();
    this.toStartedAt.clear();
    this.routingLeases.clear();
    this.toManagedMeta.clear();
    this.creatingSessions.clear();
    this.sessionLoadWindows.clear();
    this.liveSessionIds.clear();
    this.staleBridgeBindings.clear();
    this.routeTokens.clear();
  }

  /** Clear in-memory state and delete persist file. Used on clean shutdown. （メモリ上の状態を消去し永続化ファイルも削除する。正常終了時に使う） */
  clearAll(): void {
    this.dispose();
    if (this.persistPath && existsSync(this.persistPath)) {
      try {
        unlinkSync(this.persistPath);
      } catch {
        // best-effort
        // ベストエフォート
      }
    }
  }

  // 【補足】永続化ファイルを読み込み検証する。JSON として壊れている、またはオブジェクトでない場合は
  // `.corrupt-<時刻>` に退避（隔離）して undefined を返す（起動を止めないため）。形式不正のエントリは
  // droppedKeys として報告し、正しいものだけを返す。
  private readPersistedEntries():
    | {
        entries: Record<string, PersistedEntry>;
        dropped: number;
        droppedKeys: string[];
      }
    | undefined {
    const persistPath = this.persistPath;
    if (!persistPath || !existsSync(persistPath)) return undefined;

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(persistPath, 'utf-8'));
    } catch (error) {
      const quarantinePath = `${persistPath}.corrupt-${Date.now()}`;
      try {
        renameSync(persistPath, quarantinePath);
      } catch {
        // Keep startup available even if quarantine itself fails.
        // 隔離（退避）自体が失敗しても、起動はできる状態を保つ。
      }
      process.stderr.write(
        `[SessionRouter] Corrupted persist file at ${sanitizeLogText(persistPath, 1024)}: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 512)}\n`,
      );
      return undefined;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      const quarantinePath = `${persistPath}.corrupt-${Date.now()}`;
      try {
        renameSync(persistPath, quarantinePath);
      } catch {
        // Keep startup available even if quarantine itself fails.
        // 隔離（退避）自体が失敗しても、起動はできる状態を保つ。
      }
      process.stderr.write(
        `[SessionRouter] Invalid route store at ${sanitizeLogText(persistPath, 1024)}: expected an object\n`,
      );
      return undefined;
    }

    const entries: Record<string, PersistedEntry> = {};
    const droppedKeys: string[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (this.isPersistedEntry(value)) entries[key] = value;
      else droppedKeys.push(key);
    }
    return { entries, dropped: droppedKeys.length, droppedKeys };
  }

  // 【補足】永続化エントリの実行時型チェック（型ガード）。必須フィールドと任意フィールドの型・値域を検証する。
  private isPersistedEntry(value: unknown): value is PersistedEntry {
    if (typeof value !== 'object' || value === null) return false;
    const entry = value as Record<string, unknown>;
    const target = entry['target'];
    if (typeof target !== 'object' || target === null) return false;
    const typedTarget = target as Record<string, unknown>;
    const wellFormed =
      typeof entry['sessionId'] === 'string' &&
      entry['sessionId'].length > 0 &&
      typeof entry['cwd'] === 'string' &&
      entry['cwd'].length > 0 &&
      (entry['turns'] === undefined ||
        (Number.isSafeInteger(entry['turns']) &&
          Number(entry['turns']) >= 0)) &&
      (entry['startedAt'] === undefined ||
        (typeof entry['startedAt'] === 'number' &&
          Number.isFinite(entry['startedAt']) &&
          entry['startedAt'] >= 0)) &&
      typeof typedTarget['channelName'] === 'string' &&
      typeof typedTarget['senderId'] === 'string' &&
      typeof typedTarget['chatId'] === 'string' &&
      (typedTarget['messageRoute'] === undefined ||
        typeof typedTarget['messageRoute'] === 'string') &&
      (typedTarget['threadId'] === undefined ||
        typeof typedTarget['threadId'] === 'string') &&
      (typedTarget['isGroup'] === undefined ||
        typeof typedTarget['isGroup'] === 'boolean');
    if (!wellFormed) return false;
    if (entry['isolation'] === undefined) return true;
    return (
      entry['isolation'] === 'worktree' &&
      typeof entry['workspaceCwd'] === 'string' &&
      entry['workspaceCwd'].length > 0
    );
  }

  // 【補足】ルート表を JSON ファイルに書き出す。一時ファイルに書いてから rename で置き換える
  // （アトミック更新）。パーミッションは 0o600。失敗してもログに出すだけで例外は投げない。
  private persist(): void {
    if (!this.persistPath) return;

    const data: Record<string, PersistedEntry> = {};
    for (const [key, sessionId] of this.toSession) {
      const target = this.toTarget.get(sessionId);
      if (!target) continue;
      data[key] = {
        sessionId,
        target,
        cwd: this.toCwd.get(sessionId) ?? this.defaultCwd,
        ...(this.toTurns.has(sessionId)
          ? { turns: this.toTurns.get(sessionId) }
          : {}),
        ...(this.toStartedAt.has(sessionId)
          ? { startedAt: this.toStartedAt.get(sessionId) }
          : {}),
        ...(this.toManagedMeta.get(sessionId) ?? {}),
      };
    }

    const dir = dirname(this.persistPath);
    const tempPath = join(
      dir,
      `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}.tmp`,
    );
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Windows and some filesystems do not implement POSIX modes.
        // Windows や一部のファイルシステムは POSIX のパーミッションを実装していない。
      }
      writeFileSync(tempPath, JSON.stringify(data, null, 2), {
        encoding: 'utf-8',
        mode: 0o600,
      });
      renameSync(tempPath, this.persistPath);
      try {
        chmodSync(this.persistPath, 0o600);
      } catch {
        // Windows and some filesystems do not implement POSIX modes.
        // Windows や一部のファイルシステムは POSIX のパーミッションを実装していない。
      }
    } catch (error) {
      process.stderr.write(
        `[SessionRouter] Failed to persist routes at ${sanitizeLogText(this.persistPath, 1024)}: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 512)}\n`,
      );
    } finally {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // best-effort temp cleanup
        // ベストエフォートの一時ファイル削除
      }
    }
  }

  private restoreRotationState(sessionId: string, entry: PersistedEntry): void {
    if (entry.turns !== undefined) this.toTurns.set(sessionId, entry.turns);
    if (entry.startedAt !== undefined)
      this.toStartedAt.set(sessionId, entry.startedAt);
  }

  // 【補足】ブリッジで新規セッションを作る。作成完了前に死んだ（ロードウィンドウに記録された）場合は
  // もう 1 回だけ作り直し、それでも死んだら例外。
  private async createLiveSession(
    cwd: string,
    loadWindow: SessionLoadWindow,
    routingKey: string,
    options: ChannelAgentBridgeSessionOptions,
    operation: SessionOperation,
  ): Promise<string> {
    const maxAttempts = 2;
    let lastDeadSessionId: string | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const sessionId = await this.bridge.newSession(cwd, options, operation);
      try {
        this.assertOperationCurrent(operation);
      } catch (error) {
        this.scheduleDiscardInvalidatedSession(sessionId, operation);
        throw error;
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Invalid session ID from bridge');
      }
      if (!loadWindow.delete(sessionId)) {
        return sessionId;
      }
      lastDeadSessionId = sessionId;
    }
    throw new Error(
      `Session ${lastDeadSessionId ?? 'unknown'} died before routing completed (${maxAttempts}/${maxAttempts} attempts, key ${routingKey})`,
    );
  }

  // 【補足】ロードウィンドウを開く。開いている間に死亡通知されたセッション ID がこの Set に記録される。
  // 必ず finally で endSessionLoad() を呼んで閉じる。
  private beginSessionLoad(): SessionLoadWindow {
    const loadWindow: SessionLoadWindow = new Set();
    this.sessionLoadWindows.add(loadWindow);
    return loadWindow;
  }

  // 【補足】SessionOperation を作る。キーのルートトークンを取得（無ければ新規作成）し、現在の世代を記録する。
  // `Promise.resolve().then(() => run(operation))` で run の実行をマイクロタスクに遅らせ、operation を
  // creatingSessions に登録し終えてから処理が始まるようにしている。失敗時は無効化エラーを優先して投げる。
  private createSessionOperation(
    key: string,
    target: SessionTarget,
    run: (operation: SessionOperation) => Promise<string>,
  ): SessionOperation {
    let routeToken = this.routeTokens.get(key);
    if (!routeToken) {
      routeToken = {};
      this.routeTokens.set(key, routeToken);
    }
    const operation: SessionOperation = {
      promise: Promise.resolve(''),
      target,
      lifecycleGeneration: this.lifecycleGeneration,
      routeToken,
    };
    operation.promise = Promise.resolve()
      .then(() => run(operation))
      .catch((error: unknown) => {
        this.assertOperationCurrent(operation);
        throw error;
      });
    return operation;
  }

  // 【補足】キーのルートトークンを捨て、進行中の処理を無効化する（ルート削除/付け替え時に呼ぶ）。
  private invalidateRouteOperation(key: string): void {
    this.routeTokens.delete(key);
    const operation = this.creatingSessions.get(key);
    if (!operation) return;
    this.invalidateOperation(operation);
    this.creatingSessions.delete(key);
  }

  private invalidateOperation(operation: SessionOperation): void {
    operation.invalidationError ??= new Error(
      'Session route operation was invalidated',
    );
  }

  // 【補足】処理がまだ有効か（世代が同じで無効化されていないか）を検査し、無効なら例外を投げる。
  private assertOperationCurrent(operation: SessionOperation): void {
    if (operation.lifecycleGeneration !== this.lifecycleGeneration) {
      this.invalidateOperation(operation);
    }
    if (operation.invalidationError) {
      throw operation.invalidationError;
    }
  }

  // 【補足】結果の採用前検査: ルートトークンが変わっていない、かつキーがそのセッションを指していることも確認する。
  private assertOperationResultCurrent(
    key: string,
    sessionId: string,
    operation: SessionOperation,
  ): void {
    if (operation.routeToken !== this.routeTokens.get(key)) {
      this.invalidateOperation(operation);
    }
    if (this.toSession.get(key) !== sessionId) {
      this.invalidateOperation(operation);
    }
    this.assertOperationCurrent(operation);
  }

  // 【補足】キーにセッションも進行中処理も無くなったら、そのキーのルートトークンを片付ける（メモリリーク防止）。
  private releaseRouteToken(key: string, operation: SessionOperation): void {
    if (
      this.routeTokens.get(key) === operation.routeToken &&
      !this.toSession.has(key) &&
      !this.creatingSessions.has(key)
    ) {
      this.routeTokens.delete(key);
    }
  }

  // 【補足】無効化された処理が作ったセッションを、どのルートからも参照されていなければ非同期に破棄する。
  private scheduleDiscardInvalidatedSession(
    sessionId: string,
    operation: SessionOperation,
  ): void {
    if ([...this.toSession.values()].includes(sessionId)) return;
    try {
      void this.bridge
        .discardSession?.(sessionId, operation)
        .catch(() => undefined);
    } catch {
      // Best-effort cleanup must not replace the terminal invalidation.
      // ベストエフォートの後片付けが、本来の無効化エラーを置き換えてはならない。
    }
  }

  private scheduleManagedDiscard(
    bridge: ChannelAgentBridge,
    sessionId: string,
    bindingToken: object,
  ): void {
    try {
      void bridge
        .discardSession?.(sessionId, bindingToken)
        .catch(() => undefined);
    } catch {
      // Best-effort cleanup must not block bridge recovery.
      // ベストエフォートの後片付けがブリッジの復旧を妨げてはならない。
    }
  }

  // 【補足】Deferred を作る。`let x!: T` の `!` は「後で必ず代入される」と TypeScript に伝える
  // 明確な代入アサーション（definite assignment assertion）。Promise のコンストラクタ内で同期的に代入される。
  private createSessionReservation(): SessionReservation {
    let resolveReservation!: (sessionId: string) => void;
    let rejectReservation!: (error: unknown) => void;
    const promise = new Promise<string>((resolve, reject) => {
      resolveReservation = resolve;
      rejectReservation = reject;
    });
    return {
      promise,
      resolve: resolveReservation,
      reject: rejectReservation,
    };
  }

  private endSessionLoad(loadWindow: SessionLoadWindow): void {
    this.sessionLoadWindows.delete(loadWindow);
  }
}
