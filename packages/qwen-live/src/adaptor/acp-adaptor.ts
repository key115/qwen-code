/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Drives any ACP agent (JSON-RPC over stdio) as a backend. One child
 * process multiplexes every session this adaptor created; qwen-code's own
 * `qwen --acp` mode is the primary target, but nothing here is qwen
 * specific except the explicitly named ext methods.
 *
 * Protocol facts this adaptor is built on:
 * - `session/prompt` PREEMPTS: a second prompt while one is in flight
 *   aborts the running turn. Every send therefore funnels through one
 *   `sendPromptNow()` (guarded by an assertion) — either directly when
 *   idle or from the single turn-end continuation.
 * - Steering is PULLED by the agent: qwen-code calls the client ext
 *   method `craft/drainMidTurnQueue` between tool batches (2s timeout;
 *   a -32601 reply or three consecutive timeouts permanently disables
 *   draining for the session). Our drain handler answers synchronously
 *   from local state, so we can never trip that latch. Until the agent
 *   has drained once, steering honestly reports 'queued'.
 * - `session/request_permission` is an inbound RPC: park the resolver
 *   until the user answers aloud. The reply MUST select an offered
 *   optionId (the agent validates); pick the least-escalating one.
 * - Sessions live in the child's memory (no resume in this adaptor), so
 *   a crashed child recovers nothing: every session is closed, and the
 *   next createSession respawns under a new generation.
 *
 * Public message, plan and tool updates also feed the read-only task UI;
 * these activity events never enter the voice model. Thought chunks and
 * unknown update kinds remain ignored.
 *
 * Ext-method name constants are duplicated from
 * packages/acp-bridge/src/status.ts by design: qwen-live must not depend
 * on acp-bridge or the channels packages.
 *
 * 日本語
 * 任意の ACP エージェント（stdio 上の JSON-RPC）をバックエンドとして操作する。このアダプターが作成した
 * すべてのセッションは 1 つの子プロセスに多重化される。qwen-code 自身の `qwen --acp` モードが主な対象だが、
 * 明示的に名前を付けた拡張メソッド（ext method）以外に qwen 固有の部分はない。
 *
 * このアダプターが前提とするプロトコル上の事実:
 * - `session/prompt` は「割り込む（PREEMPT）」: 実行中に 2 つ目の prompt を送ると、実行中のターンが中断される。
 *   そのため送信はすべて 1 つの `sendPromptNow()`（アサーションで保護）に集約される。アイドル時に直接呼ぶか、
 *   唯一のターン終了後の継続処理から呼ぶかのどちらかである。
 * - ステアリング（実行中ターンへの追加指示）はエージェントが「取りに来る（PULL）」: qwen-code はツール実行の
 *   バッチの合間にクライアント側の拡張メソッド `craft/drainMidTurnQueue` を呼ぶ（2 秒タイムアウト。
 *   -32601 応答か 3 回連続のタイムアウトで、そのセッションの drain は恒久的に無効化される）。
 *   こちらの drain ハンドラはローカル状態から同期的に応答するので、その無効化ラッチを踏むことはない。
 *   エージェントが一度 drain するまでは、ステアリングは正直に 'queued' と報告する。
 * - `session/request_permission` は受信側の RPC: ユーザーが声で答えるまで resolver を保留（park）する。
 *   応答は提示された optionId のいずれかを必ず選ばなければならない（エージェントが検証する）。
 *   最も範囲の狭い選択肢を選ぶ。
 * - セッションは子プロセスのメモリ上にある（このアダプターには再開機能がない）ので、子プロセスが
 *   クラッシュすると何も復旧できない。すべてのセッションは閉じられ、次の createSession で
 *   新しい世代（generation）として子プロセスを起動し直す。
 *
 * 公開されるメッセージ・計画・ツールの更新は、読み取り専用のタスク UI にも供給される。
 * これらのアクティビティイベントが音声モデルに入ることはない。思考（thought）チャンクと
 * 未知の更新種別は引き続き無視される。
 *
 * 拡張メソッド名の定数は、設計上 packages/acp-bridge/src/status.ts から複製している。
 * qwen-live は acp-bridge や channels パッケージに依存してはならないためである。
 * 【補足】このファイルの役割: 上記のとおり。packages/qwen-live/src/daemon.ts の buildAdaptor() で
 * 設定の backend 種別が ACP のときに new AcpAdaptor() される。ACP（Agent Client Protocol）は
 * エディタ等のクライアントとコーディングエージェント間の JSON-RPC プロトコルで、通信には
 * @agentclientprotocol/sdk の ClientSideConnection を使う（こちらがクライアント側）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { publicActivity } from './public-activity.js';
import { basename } from 'node:path';
import { Writable } from 'node:stream';
import { Readable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';
import type { Client } from '@agentclientprotocol/sdk';
import { LiveLogger } from '../logger.js';
import {
  clampTail,
  classifyOption,
  describeToolCall,
  isRecord,
  MAX_DETAIL_CHARS,
  MAX_SUMMARY_CHARS,
  pickLeastEscalating,
  sanitizeTitleLine,
  stripControlSequences,
  tailSlice,
} from './adaptor-utils.js';
import type {
  BackendAdaptor,
  BackendCapabilities,
  BackendEvent,
  BackendHandle,
  CancelJobResult,
  ContentBlock,
  PermissionDecision,
  PermissionOption,
  PermissionOptionKind,
  PromptReceipt,
  SessionSummary,
} from './types.js';
import { AsyncEventQueue } from './async-event-queue.js';

// Match upstream's 30s native handshake budget for loaded macOS runners.
// 負荷の高い macOS ランナー向けの、上流と同じ 30 秒のネイティブなハンドシェイク予算に合わせる。
export const ACP_INIT_TIMEOUT_MS = 30_000;
// Adapter-backed agents are commonly launched through `npx`. On a cold cache,
// a package runner may need to download and install the adapter (and its CLI
// dependencies) before it can read the ACP initialize request from stdin.
// Keep native binaries fail-fast while allowing that one-time bootstrap to
// finish instead of killing npm midway and leaving its _npx cache incomplete.
//
// 日本語
// アダプター経由のエージェントは `npx` で起動されることが多い。キャッシュが冷えている場合、パッケージランナーは
// stdin から ACP の initialize リクエストを読めるようになる前に、アダプター（とその CLI 依存）を
// ダウンロード・インストールする必要があるかもしれない。ネイティブバイナリは早期失敗のままにしつつ、
// その 1 回限りのブートストラップは完了させる（npm を途中で殺して _npx キャッシュを不完全にしない）。
// 【補足】KILL_GRACE_MS: SIGTERM から SIGKILL までの猶予。MAX_PENDING_PROMPTS: 実行中に積める次ターンの上限。
// DRAIN_BATCH: 1 回の drain で渡すステアリング文の最大数。
export const ACP_PACKAGE_RUNNER_INIT_TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 2_000;
const MAX_PENDING_PROMPTS = 8;
const DRAIN_BATCH = 10;

// Duplicated from packages/acp-bridge/src/status.ts (see header note).
// packages/acp-bridge/src/status.ts からの複製（冒頭の説明を参照）。
// 【補足】上から順に、ステアリング取得（エージェント→クライアント）、ライブ音声会話モードの有効化
// （クライアント→エージェント）、ユーザーへの能動的な発話要求（エージェント→クライアント）の拡張メソッド名。
const DRAIN_MID_TURN_QUEUE_METHOD = 'craft/drainMidTurnQueue';
const LIVE_CONVERSATION_METHOD = 'qwen/control/session/live-conversation';
const SPEAK_TO_USER_METHOD = 'qwen/control/live/speak-to-user';

/**
 * Structural subset of ClientSideConnection used here. Unit tests inject
 * a fake; production builds the real connection from the spawned child.
 *
 * 日本語
 * ここで使う ClientSideConnection の構造的な部分集合。ユニットテストは偽物を注入し、本番では
 * 起動した子プロセスから本物の接続を構築する。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、implements を書かなくても
 * 同じ形のメソッドを持つオブジェクトなら代入できる（Java の名前的型付けとの違い）。
 */
export interface AcpConnectionLike {
  initialize(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  authenticate(params: Record<string, unknown>): Promise<unknown>;
  newSession(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  prompt(params: Record<string, unknown>): Promise<{ stopReason?: string }>;
  cancel(params: Record<string, unknown>): Promise<void>;
  extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  setSessionMode(params: Record<string, unknown>): Promise<unknown>;
}

// 【補足】アダプターの設定。command/args/env で起動するエージェントを指定し、cwd/defaultCwd は
// 子プロセスとセッションの作業ディレクトリ。設定値は config.ts のバックエンド定義から渡される。
export interface AcpAdaptorOptions {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  defaultCwd?: string;
  logger?: LiveLogger;
  /** Test seam: build the connection instead of spawning. （テスト用の差し込み口。子プロセスを起動せずに接続を構築する） */
  connect?: (
    client: Client,
    onExit: (info: { code: number | null; signal: string | null }) => void,
  ) => Promise<AcpConnectionLike>;
}

// 【補足】ユーザーの音声回答待ちで保留中の権限要求。resolve を呼ぶとエージェントへの RPC 応答が返る。
interface ParkedPermission {
  resolve: (response: Record<string, unknown>) => void;
  options: readonly PermissionOption[];
}

// 【補足】セッションごとの状態。
// - busy / activeJobRef: 実行中のターンとその jobRef。cancellingJobRef: キャンセル要求済みの jobRef
// - turnBuffer: 現在のターンの回答テキストの蓄積（turn_complete の summary/detail になる）
// - steerQueue: エージェントの drain を待つステアリング文。pendingPrompts: 実行中に届いた次ターン
// - parkedPermissions: 保留中の権限要求。queue: このセッションの BackendEvent キュー
interface AcpSessionState {
  /** Generation of the connection this session belongs to. （このセッションが属する接続の世代。子プロセス再起動後の古いセッションを見分ける） */
  generation: number;
  closed: boolean;
  busy: boolean;
  activeJobRef?: string;
  cancellingJobRef?: string;
  turnBuffer: string;
  steerQueue: string[];
  pendingPrompts: Array<{ jobRef: string; blocks: ContentBlock[] }>;
  parkedPermissions: Map<string, ParkedPermission>;
  label?: string;
  cwd?: string;
  queue: AsyncEventQueue<BackendEvent>;
}

// 【補足】ACP エージェント用の BackendAdaptor 実装。主な流れ:
// 1. ensureChild() で子プロセスを起動し initialize ハンドシェイク（遅延起動・同時呼び出しはメモ化）
// 2. createSession() で session/new、権限確認ありのモードを選択、ライブ会話モードを有効化
// 3. prompt() でアイドルなら即送信、実行中ならステアリング or 次ターンとして待機
// 4. エージェントからの通知（sessionUpdate / requestPermission / extMethod）を buildClient() で受け、
//    BackendEvent に変換してセッションの queue に push する
export class AcpAdaptor implements BackendAdaptor {
  readonly name: string;

  private readonly options: AcpAdaptorOptions;
  private readonly logger: LiveLogger;
  private readonly sessions = new Map<string, AcpSessionState>();
  private connection?: AcpConnectionLike;
  private child?: ChildProcess;
  /** Increments on every respawn; dead-generation handles are rejected. （再起動のたびに増える。死んだ世代のハンドルは拒否される） */
  private generation = 0;
  private turnSeq = 0;
  private permSeq = 0;
  /** Flip on first inbound drain; resets on respawn. See header. （最初の drain 受信で true になり、再起動でリセットされる。冒頭の説明を参照） */
  private drainObserved = false;
  private imageInput = false;
  private proactiveSpeak = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: AcpAdaptorOptions) {
    this.name = options.name;
    this.options = options;
    this.logger = options.logger ?? new LiveLogger('error');
  }

  capabilities(): BackendCapabilities {
    return {
      // 'native' only once the agent has actually drained once; before
      // that (and on non-qwen agents, forever) steering degrades to
      // queue-until-idle — reporting 'native' would be a lie the voice
      // model's joinedActiveTurn receipts would repeat.
      // エージェントが実際に一度 drain した後にのみ 'native' とする。それまで（qwen 以外のエージェントでは永遠に）
      // ステアリングは「アイドルになるまで待機」に縮退する。'native' と報告すると、音声モデルが
      // joinedActiveTurn の受領証をそのまま繰り返し、嘘を伝えてしまう。
      steering: this.drainObserved ? 'native' : 'queued',
      imageInput: this.imageInput,
      permissionForwarding: true,
      proactiveSpeak: this.proactiveSpeak,
      sessionList: true,
      eventDelivery: 'stream',
    };
  }

  // 【補足】起動確認は「子プロセスを起動してハンドシェイクが通るか」で行う。
  async preflight(): Promise<void> {
    await this.ensureChild();
  }

  async createSession(opts?: {
    cwd?: string;
    label?: string;
  }): Promise<BackendHandle> {
    const conn = await this.ensureChild();
    const cwd = opts?.cwd ?? this.options.cwd ?? this.options.defaultCwd;
    if (cwd === undefined) {
      throw new Error(
        `acp backend '${this.name}' needs a cwd: set defaultCwd or pass one`,
      );
    }
    let response: Record<string, unknown>;
    try {
      response = await conn.newSession({
        cwd,
        mcpServers: [],
      });
    } catch (error) {
      // Fresh agents require authentication before the first session;
      // env vars alone do not set the persisted state. Retry once.
      // 新規のエージェントは最初のセッションの前に認証を要求する。環境変数だけでは永続化された
      // 状態が設定されないため。1 回だけ再試行する。
      if (!isAuthRequired(error)) {
        throw error;
      }
      await conn.authenticate({ methodId: 'openai' });
      response = await conn.newSession({ cwd, mcpServers: [] });
    }
    const sessionId = response['sessionId'];
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error(`acp backend '${this.name}' returned no sessionId`);
    }
    const state = this.trackSession(sessionId, this.generation);
    state.label = opts?.label;
    state.cwd = cwd;
    // 【補足】エージェントが提示するモードから「承認を求める」モード（id 'default'、無ければ
    // 'Ask for approval' という名前の 'read-only'）を選ぶ。音声で権限を確認する前提のため、
    // 自動承認モードのままにならないようにする。見つからなければ警告ログのみ。
    const modes = isRecord(response['modes']) ? response['modes'] : {};
    const available = Array.isArray(modes['availableModes'])
      ? modes['availableModes'].filter(isRecord)
      : [];
    const askingMode =
      available.find((mode) => mode['id'] === 'default') ??
      available.find(
        (mode) =>
          mode['id'] === 'read-only' && mode['name'] === 'Ask for approval',
      );
    if (askingMode) {
      try {
        await conn.setSessionMode({ sessionId, modeId: askingMode['id'] });
      } catch {
        this.logger.warn(
          `[acp ${this.name}] could not select the advertised asking mode; manual approval is not guaranteed`,
        );
      }
    } else {
      this.logger.warn(
        `[acp ${this.name}] no supported asking mode was advertised; manual approval is not guaranteed`,
      );
    }
    // Best effort: qwen-code swaps in live voice instructions when this
    // succeeds; other agents answer -32601 and we simply stay off.
    // ベストエフォート: 成功すれば qwen-code はライブ音声用の指示に切り替える。他のエージェントは
    // -32601（メソッドなし）を返すので、単に無効のままにする。
    // 【補足】void は Promise を待たずに捨てることを明示する書き方（fire-and-forget）。
    void this.activateLiveConversation(conn, sessionId);
    return { id: sessionId, adaptor: this.name };
  }

  async listSessions(): Promise<SessionSummary[]> {
    // Tracked-only: sessions live in the child's memory and there is no
    // portable enumeration across agents.
    // 追跡しているものだけを返す: セッションは子プロセスのメモリ上にあり、エージェント間で
    // 移植可能な列挙方法がないため。
    return [...this.sessions.entries()].flatMap(([id, state]) => [
      {
        handle: { id, adaptor: this.name },
        ...(state.label ? { label: state.label } : {}),
        ...(state.cwd ? { cwd: state.cwd } : {}),
        state: state.closed
          ? ('closed' as const)
          : state.busy
            ? ('busy' as const)
            : ('idle' as const),
      },
    ]);
  }

  // 【補足】ターンの投入。分岐:
  // 1. セッションが無い・古い世代・閉じている → rejected
  // 2. アイドル → jobRef を発行して即送信（完了は待たない）→ accepted
  // 3. 実行中で steer 指定・画像なし・drain 実績あり → steerQueue に積み、実行中ターンに合流 → accepted
  // 4. 実行中で待機列が満杯 → rejected
  // 5. それ以外 → pendingPrompts に積んで次ターンにする → queued
  async prompt(
    handle: BackendHandle,
    blocks: readonly ContentBlock[],
    opts?: { steer?: boolean },
  ): Promise<PromptReceipt> {
    const state = this.sessions.get(handle.id);
    if (!state || state.generation !== this.generation || state.closed) {
      return {
        status: 'rejected',
        note: 'that session ended when its coding agent exited; create a new session',
      };
    }
    const texts = blocks.filter(
      (block): block is Extract<ContentBlock, { type: 'text' }> =>
        block.type === 'text',
    );
    const hasImages = blocks.some((block) => block.type === 'image');

    if (!state.busy) {
      const jobRef = this.mintJobRef();
      void this.sendPromptNow(state, jobRef, blocks);
      return { status: 'accepted', jobRef };
    }
    // Busy: never send directly (it would preempt the running turn).
    // 実行中: 直接送信してはならない（実行中のターンに割り込んでしまう）。
    if (opts?.steer && !hasImages && this.drainObserved) {
      for (const text of texts) state.steerQueue.push(text.text);
      return {
        status: 'accepted',
        joinedActiveTurn: true,
        jobRef: state.activeJobRef,
        note: 'joined the currently running task',
      };
    }
    if (state.pendingPrompts.length >= MAX_PENDING_PROMPTS) {
      return {
        status: 'rejected',
        note: 'the session is busy and its queue is full; wait or stop the current task first',
      };
    }
    const jobRef = this.mintJobRef();
    state.pendingPrompts.push({ jobRef, blocks: [...blocks] });
    return {
      status: 'queued',
      jobRef,
      note: 'queued as the next task in that session',
    };
  }

  // 【補足】セッションのイベントキューを購読する。再購読すると前のイテレータは終了する（async-event-queue.ts）。
  events(
    handle: BackendHandle,
    opts?: { signal?: AbortSignal },
  ): AsyncIterable<BackendEvent> {
    const state = this.sessions.get(handle.id);
    if (!state) throw new Error(`unknown session ${handle.id}`);
    return state.queue.subscribe({
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
  }

  isBusy(handle: BackendHandle): boolean {
    return this.sessions.get(handle.id)?.busy === true;
  }

  async cancel(handle: BackendHandle): Promise<void> {
    const state = this.sessions.get(handle.id);
    const conn = this.connection;
    if (!state || state.generation !== this.generation || !conn) return;
    // The instruction was addressed to the dying turn; queued prompts
    // survive (same contract as the serve adaptor).
    // （ステアリングの）指示は終わろうとしているターン宛てだったので破棄するが、待機中のプロンプトは
    // 残す（serve アダプターと同じ契約）。
    // 【補足】保留中の権限要求も cancelled で応答して片付けてから、ACP の session/cancel を送る。
    state.steerQueue = [];
    for (const [requestId, parked] of state.parkedPermissions) {
      parked.resolve({ outcome: { outcome: 'cancelled' } });
      state.parkedPermissions.delete(requestId);
      state.queue.push({ type: 'permission_resolved', requestId, byUs: false });
    }
    await conn.cancel({ sessionId: handle.id });
  }

  // 【補足】特定の jobRef だけをキャンセルする。待機中なら列から外して即 'stopped'、実行中のターンなら
  // cancel() を送って 'stopping'（実際の終了は onTurnEnd の 'cancelled' で通知）、二重要求は 'stopping'、
  // それ以外は 'not_found'。別のターンを誤って止めないよう jobRef の一致を厳密に確認する。
  async cancelJob(
    handle: BackendHandle,
    jobRef: string,
  ): Promise<CancelJobResult> {
    const state = this.sessions.get(handle.id);
    if (
      handle.adaptor !== this.name ||
      !state ||
      state.closed ||
      state.generation !== this.generation
    )
      return 'not_found';
    const queued = state.pendingPrompts.findIndex(
      (prompt) => prompt.jobRef === jobRef,
    );
    if (queued >= 0) {
      state.pendingPrompts.splice(queued, 1);
      state.queue.push({ type: 'turn_error', jobRef, error: 'cancelled' });
      return 'stopped';
    }
    if (!state.busy || state.activeJobRef !== jobRef) return 'not_found';
    if (state.cancellingJobRef === jobRef) return 'stopping';
    state.cancellingJobRef = jobRef;
    try {
      await this.cancel(handle);
    } catch (error) {
      if (state.cancellingJobRef === jobRef) state.cancellingJobRef = undefined;
      throw error;
    }
    return 'stopping';
  }

  // 【補足】ユーザーの音声回答を、保留中の権限要求への ACP 応答に変換する。allow/deny は該当種別で
  // 最も範囲の狭い選択肢を選び、該当がなければ cancelled とする。既に解決済みなら 'already_resolved'。
  async respondPermission(
    handle: BackendHandle,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<'delivered' | 'already_resolved'> {
    const state = this.sessions.get(handle.id);
    const parked = state?.parkedPermissions.get(requestId);
    if (!state || !parked) return 'already_resolved';
    let response: Record<string, unknown>;
    if (decision === 'cancel') {
      response = { outcome: { outcome: 'cancelled' } };
    } else {
      const wanted: PermissionOptionKind =
        decision === 'allow' ? 'proceed' : 'reject';
      const option = pickLeastEscalating(parked.options, wanted);
      response = option
        ? { outcome: { outcome: 'selected', optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    }
    state.parkedPermissions.delete(requestId);
    parked.resolve(response);
    // ACP has no separate resolution event; our own vote is definitionally
    // ours.
    // ACP には独立した「解決」イベントがない。自分で投じた票なので、定義上 byUs: true である。
    state.queue.push({ type: 'permission_resolved', requestId, byUs: true });
    return 'delivered';
  }

  // 【補足】close を冪等にするため Promise をメモ化する（??= は左辺が null/undefined のときだけ代入）。
  // 失敗した場合はメモを消して再試行できるようにする。
  close(): Promise<void> {
    this.closePromise ??= this.closeChild().catch((error: unknown) => {
      this.closePromise = undefined;
      throw error;
    });
    return this.closePromise;
  }

  // 【補足】全セッションを閉じた後、子プロセスに SIGTERM を送り、KILL_GRACE_MS 後に SIGKILL、
  // その倍の時間でも終了しなければエラーにする。unref() したタイマーはプロセス終了を妨げない。
  private async closeChild(): Promise<void> {
    this.closing = true;
    for (const state of this.sessions.values()) {
      if (state.closed) continue;
      this.closeSessionState(
        state,
        'the qwen-live daemon is shutting down',
        false,
      );
    }
    const child = this.child;
    this.connection = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown) => {
          clearTimeout(escalate);
          clearTimeout(deadline);
          child.off('exit', onExit);
          if (error) reject(error);
          else resolve();
        };
        const onExit = () => finish();
        const escalate = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (error) {
            finish(error);
          }
        }, KILL_GRACE_MS);
        const deadline = setTimeout(
          () => finish(new Error('ACP child did not exit.')),
          KILL_GRACE_MS * 2,
        );
        escalate.unref?.();
        deadline.unref?.();
        child.once('exit', onExit);
        try {
          child.kill();
        } catch (error) {
          finish(error);
        }
      });
    }
    if (this.child === child) this.child = undefined;
  }

  // -- internals -----------------------------------------------------------
  // （以下は内部実装）

  // 【補足】アダプター内で一意な jobRef（'turn-1', 'turn-2', ...）を発行する。
  private mintJobRef(): string {
    this.turnSeq += 1;
    return `turn-${this.turnSeq}`;
  }

  private trackSession(id: string, generation: number): AcpSessionState {
    const existing = this.sessions.get(id);
    // A respawned agent can reuse a sessionId from a crashed process; the
    // stale entry's closed/dead-generation state would make the new session
    // dead on arrival. Replace it with a fresh state.
    // 再起動したエージェントが、クラッシュしたプロセスの sessionId を再利用することがある。古いエントリの
    // closed／死んだ世代という状態のままだと、新しいセッションが最初から死んだ状態になってしまう。
    // 新しい状態に置き換える。
    if (existing && (existing.closed || existing.generation !== generation)) {
      this.sessions.delete(id);
    }
    let state = this.sessions.get(id);
    if (!state) {
      state = {
        generation,
        closed: false,
        busy: false,
        turnBuffer: '',
        steerQueue: [],
        pendingPrompts: [],
        parkedPermissions: new Map(),
        queue: new AsyncEventQueue<BackendEvent>(),
      };
      this.sessions.set(id, state);
    }
    return state;
  }

  /**
   * The single send path. An in-flight turn means a bug elsewhere — a
   * second prompt would silently preempt and abort the running turn.
   *
   * 日本語
   * 唯一の送信経路。実行中のターンがあるならどこか別の場所のバグである。2 つ目の prompt は
   * 黙って割り込み、実行中のターンを中断させてしまう。
   * 【補足】処理の流れ: busy=true にして turn_started を push → session/prompt を await（ターン完了まで
   * 返らない）→ onTurnEnd() で結果イベントを push → continueAfterTurn() で溜まった次の指示を送る。
   * 画像は base64 文字列に変換して ACP の image ブロックにする。
   */
  private async sendPromptNow(
    state: AcpSessionState,
    jobRef: string,
    blocks: readonly ContentBlock[],
  ): Promise<void> {
    const conn = this.connection;
    if (!conn || state.generation !== this.generation || state.closed) return;
    if (state.busy) {
      throw new Error('sendPromptNow called while a turn is in flight');
    }
    state.busy = true;
    state.activeJobRef = jobRef;
    state.turnBuffer = '';
    state.queue.push({ type: 'turn_started', jobRef });
    try {
      const response = await conn.prompt({
        sessionId: this.sessionIdOf(state),
        prompt: blocks.map((block) =>
          block.type === 'image'
            ? {
                type: 'image',
                data: Buffer.from(block.data).toString('base64'),
                mimeType: block.mimeType,
              }
            : { type: 'text', text: block.text },
        ),
      });
      this.onTurnEnd(state, jobRef, response.stopReason);
    } catch (error) {
      // The exit handler already reported the child's death; do not
      // double-report it as a turn error.
      // 子プロセスの終了は exit ハンドラが既に報告済みなので、ターンエラーとして二重に報告しない。
      if (state.closed) return;
      this.onTurnEnd(state, jobRef, undefined, error);
    }
    this.continueAfterTurn(state);
  }

  // 【補足】ターン終了の後始末と結果イベントの生成。古い世代や別の jobRef なら何もしない。
  // stopReason の対応: end_turn → turn_complete（蓄積した回答を summary/detail に）、cancelled / refusal /
  // max_tokens / max_turn_requests / その他 → それぞれの理由を持つ turn_error。
  private onTurnEnd(
    state: AcpSessionState,
    jobRef: string,
    stopReason: string | undefined,
    error?: unknown,
  ): void {
    if (
      state.closed ||
      state.generation !== this.generation ||
      state.activeJobRef !== jobRef
    )
      return;
    state.busy = false;
    const detail = state.turnBuffer.trim();
    state.turnBuffer = '';
    state.activeJobRef = undefined;
    state.cancellingJobRef = undefined;
    if (error !== undefined) {
      const message =
        error instanceof Error ? error.message : String(error ?? 'failed');
      state.queue.push({ type: 'turn_error', jobRef, error: message });
      return;
    }
    switch (stopReason) {
      case 'end_turn':
        state.queue.push({
          type: 'turn_complete',
          jobRef,
          summary: clampTail(detail, MAX_SUMMARY_CHARS),
          ...(detail ? { detail } : {}),
        });
        return;
      case 'cancelled':
        // live-session maps this literal to the calm cancelled-complete.
        // live-session はこのリテラル（'cancelled'）を、落ち着いた「キャンセル完了」に対応付ける。
        state.queue.push({ type: 'turn_error', jobRef, error: 'cancelled' });
        return;
      case 'refusal':
        state.queue.push({
          type: 'turn_error',
          jobRef,
          error: 'the agent declined to continue the task',
        });
        return;
      case 'max_tokens':
      case 'max_turn_requests':
        state.queue.push({
          type: 'turn_error',
          jobRef,
          error:
            'the task stopped early (token or turn limit); ask to continue it',
        });
        return;
      default:
        state.queue.push({
          type: 'turn_error',
          jobRef,
          error: 'the turn ended unexpectedly',
        });
    }
  }

  /**
   * The turn-end continuation: deliver whatever accumulated while busy.
   * Undrained steer texts lead the next prompt; a queued prompt follows
   * (or the steer texts stand alone) under the pending prompt's
   * pre-minted jobRef. This is why a joinedActiveTurn receipt is never
   * lost — the instruction degrades to next-turn delivery, the same
   * contract the serve adaptor implements.
   *
   * 日本語
   * ターン終了後の継続処理: 実行中に溜まったものを届ける。drain されなかったステアリング文が次の
   * プロンプトの先頭になり、待機中のプロンプトがそれに続く（またはステアリング文だけで送る）。jobRef は
   * 待機中プロンプトの事前に発行した jobRef を使う。このため joinedActiveTurn の受領証が失われることはない。
   * 指示は「次のターンでの配信」に縮退するだけで、serve アダプターが実装しているのと同じ契約である。
   */
  private continueAfterTurn(state: AcpSessionState): void {
    if (state.closed || state.generation !== this.generation) return;
    const steers = state.steerQueue.splice(0);
    const next = state.pendingPrompts.shift();
    if (!steers.length && !next) return;
    const jobRef = next?.jobRef ?? this.mintJobRef();
    const blocks: ContentBlock[] = steers.map((text) => ({
      type: 'text' as const,
      text,
    }));
    if (next) blocks.push(...next.blocks);
    void this.sendPromptNow(state, jobRef, blocks);
  }

  // 【補足】状態オブジェクトから逆引きでセッション ID を求める（線形探索。セッション数は少ない前提）。
  private sessionIdOf(state: AcpSessionState): string {
    for (const [id, candidate] of this.sessions) {
      if (candidate === state) return id;
    }
    throw new Error('session state not registered');
  }

  private connecting?: Promise<AcpConnectionLike>;

  private async ensureChild(): Promise<AcpConnectionLike> {
    if (this.connection) return this.connection;
    if (this.closing) {
      throw new Error(`acp backend '${this.name}' is closed`);
    }
    // Memoize: two concurrent callers (session_create + a handoff whose
    // default was cleared) both pass the this.connection guard and each
    // spawns its own child, orphaning one. Return the in-flight promise.
    // メモ化: 2 つの同時呼び出し（session_create と、既定がクリアされた handoff）が両方とも
    // this.connection のガードを通過すると、それぞれが子プロセスを起動し、片方が孤児になる。
    // 進行中の Promise を返す。
    if (this.connecting) return this.connecting;
    this.connecting = this.startChild();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  // 【補足】子プロセスを新しい世代として起動し、ACP の initialize ハンドシェイクを行う。
  // 1. 世代を進め、能力フラグをリセットする
  // 2. 起動（テスト時は options.connect で偽の接続）
  // 3. initialize・タイムアウト・子プロセス終了の 3 つを Promise.race で競わせる
  // 4. 応答から画像入力の可否を読み取り、'openai' 認証方式があれば認証を試みる
  // 5. 接続を保存し、本番の exit ハンドラを登録する
  private async startChild(): Promise<AcpConnectionLike> {
    this.generation += 1;
    this.drainObserved = false;
    this.imageInput = false;
    this.proactiveSpeak = false;
    const client = this.buildClient();
    let conn: AcpConnectionLike;
    let exited: Promise<never> | undefined;
    if (this.options.connect) {
      conn = await this.options.connect(client, (info) =>
        this.onChildExit(info.code, info.signal),
      );
    } else {
      const spawned = this.spawnChild(client);
      conn = spawned.connection;
      this.child = spawned.child;
      exited = spawned.exitPromise;
    }
    // Race the handshake against both a timeout and child exit — a
    // crash-on-boot must fail in milliseconds, not after the deadline.
    // ハンドシェイクをタイムアウトと子プロセス終了の両方と競わせる。起動直後のクラッシュは
    // 期限切れを待たずにミリ秒単位で失敗しなければならない。
    const initializeTimeoutMs = this.initializeTimeoutMs();
    if (initializeTimeoutMs > ACP_INIT_TIMEOUT_MS) {
      this.logger.info(
        `[acp ${this.name}] starting through a package runner; a cold adapter install may take up to 5 minutes`,
      );
    }
    const racers: Array<Promise<unknown>> = [
      conn.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'qwen-live', version: '0.1.0' },
      }),
      this.handshakeDeadline(initializeTimeoutMs),
    ];
    if (exited) racers.push(exited);
    let initialized: Record<string, unknown>;
    try {
      initialized = (await Promise.race(racers)) as Record<string, unknown>;
    } catch (error) {
      // A failed handshake (timeout, protocol error, child exit, or spawn
      // error) must not leak the spawned child: kill it so it cannot
      // later exit and tear down a healthy respawned connection (R1-5),
      // and so orphan agent processes do not accumulate per retry (R1-47).
      // 失敗したハンドシェイク（タイムアウト、プロトコルエラー、子プロセス終了、起動エラー）で、起動した
      // 子プロセスを漏らしてはならない。後から終了して、再起動した健全な接続を壊さないよう（R1-5）、
      // また再試行のたびに孤児のエージェントプロセスが溜まらないよう（R1-47）、kill する。
      // 【補足】R1-5 / R1-47 はレビュー指摘の番号と思われる【推測】。
      this.killChild();
      throw normalizeInitializeError(this.name, error);
    }
    const caps = isRecord(initialized['agentCapabilities'])
      ? initialized['agentCapabilities']
      : {};
    const promptCaps = isRecord(caps['promptCapabilities'])
      ? caps['promptCapabilities']
      : {};
    this.imageInput = promptCaps['image'] === true;
    const authMethods = Array.isArray(initialized['authMethods'])
      ? initialized['authMethods']
      : [];
    const hasOpenAi = authMethods.some(
      (method) => isRecord(method) && method['id'] === 'openai',
    );
    if (hasOpenAi) {
      // Non-fatal: the -32000 retry at newSession is the backstop.
      // 致命的ではない: newSession での -32000（認証必要）時の再試行が最後の砦になる。
      try {
        await conn.authenticate({ methodId: 'openai' });
      } catch {
        /* retried on demand */
        // （必要になった時点で再試行される）
      }
    }
    this.connection = conn;
    // Attach the real exit handler only after the handshake succeeds, so a
    // stale orphan child's late exit cannot tear down the healthy
    // respawned connection (R1-5). The handshake-race exitPromise above
    // handles pre-handshake exits.
    // 本物の exit ハンドラはハンドシェイク成功後にだけ登録する。そうすれば、古い孤児の子プロセスが
    // 遅れて終了しても、再起動した健全な接続を壊せない（R1-5）。ハンドシェイク前の終了は、上の
    // ハンドシェイク競争用の exitPromise が扱う。
    if (this.child) {
      const healthyChild = this.child;
      healthyChild.once('exit', (code, signal) => {
        // Only react if this child is still the active one.
        // この子プロセスがまだ現役の場合にだけ反応する。
        if (this.child === healthyChild) {
          this.onChildExit(code, signal);
        }
      });
    }
    return conn;
  }

  // 【補足】ハンドシェイク失敗時に子プロセスを停止する（SIGTERM → 猶予後に SIGKILL）。
  private killChild(): void {
    const child = this.child;
    if (!child?.kill) return;
    try {
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already dead */
          // （既に終了している）
        }
      }, KILL_GRACE_MS);
      timer.unref?.();
    } catch {
      /* already dead */
      // （既に終了している）
    }
    this.child = undefined;
  }

  // 【補足】npx などのパッケージランナー経由なら 5 分、それ以外は 30 秒のハンドシェイク期限。
  private initializeTimeoutMs(): number {
    return isPackageRunner(this.options.command)
      ? ACP_PACKAGE_RUNNER_INIT_TIMEOUT_MS
      : ACP_INIT_TIMEOUT_MS;
  }

  // 【補足】期限で reject するだけの Promise（Promise<never> は決して正常値で resolve しないことを表す）。
  private handshakeDeadline(timeoutMs: number): Promise<never> {
    return new Promise((_, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`acp backend '${this.name}' did not initialize`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  // 【補足】エージェントを子プロセスとして起動し、stdin/stdout を Web Streams に変換して
  // 改行区切り JSON（ndJsonStream）の ACP 接続を作る。stderr はログに流すだけ。
  private spawnChild(client: Client): {
    connection: AcpConnectionLike;
    child: ChildProcess;
    exitPromise: Promise<never>;
  } {
    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? this.options.defaultCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        ...this.options.env,
        // Without this the qwen CLI re-execs itself and the stdio pipes
        // attach to a process that immediately exits.
        // これが無いと qwen CLI は自分自身を再実行（re-exec）し、stdio パイプがすぐ終了するプロセスに
        // つながってしまう。
        QWEN_CODE_NO_RELAUNCH: 'true',
      },
    });
    const stdout = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
    const stdin = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>;
    const connection = new ClientSideConnection(
      () => client,
      ndJsonStream(stdin, stdout),
    );
    // stderr is human diagnostics, not protocol.
    // stderr は人間向けの診断情報であり、プロトコルではない。
    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim().slice(0, 500);
      if (line) this.logger.info?.(`[acp ${this.name}] ${line}`);
    });
    // The exit promise feeds the handshake race: a child that dies before
    // initialize completes must fail preflight immediately.
    // この exit 用の Promise はハンドシェイク競争に使われる。initialize 完了前に死んだ子プロセスは、
    // 直ちに preflight を失敗させなければならない。
    const exitPromise = new Promise<never>((_, reject) => {
      // A spawn failure (ENOENT) emits 'error', never 'exit'; without
      // this listener the process dies with an uncaught error (R1-31).
      // 起動失敗（ENOENT）は 'error' を発行し、'exit' は発行しない。このリスナーが無いと、
      // 未捕捉のエラーでプロセス（デーモン）が落ちる（R1-31）。
      child.once('error', (error) => {
        reject(
          new Error(
            `acp backend '${this.name}' failed to spawn: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      });
      child.once('exit', (code, signal) => {
        reject(
          new Error(
            `acp backend '${this.name}' exited before initializing (code ${String(code)}, signal ${String(signal)})`,
          ),
        );
      });
    });
    return { connection, child, exitPromise };
  }

  // 【補足】子プロセスが予期せず終了したときの処理。接続を捨て、現世代の全セッションを閉じる
  // （実行中のターンには turn_error を送る）。次の createSession で新しい子プロセスが起動される。
  private onChildExit(code: number | null, signal: string | null): void {
    if (this.closing) return;
    this.connection = undefined;
    this.child = undefined;
    const detail = `the coding agent process exited unexpectedly (code ${String(code)}, signal ${String(signal)})`;
    for (const state of this.sessions.values()) {
      if (state.generation !== this.generation || state.closed) continue;
      this.closeSessionState(state, detail, true);
    }
  }

  // 【補足】セッションを閉じる共通処理。保留中の権限要求を cancelled で解決し、必要なら実行中ターンを
  // turn_error にし、待機列を捨て、session_closed を送ってキューを終了する。
  private closeSessionState(
    state: AcpSessionState,
    detail: string,
    busyError: boolean,
  ): void {
    for (const [requestId, parked] of state.parkedPermissions) {
      parked.resolve({ outcome: { outcome: 'cancelled' } });
      state.parkedPermissions.delete(requestId);
      state.queue.push({ type: 'permission_resolved', requestId, byUs: false });
    }
    if (busyError && state.busy && state.activeJobRef) {
      state.queue.push({
        type: 'turn_error',
        jobRef: state.activeJobRef,
        error: detail,
      });
    }
    state.closed = true;
    state.busy = false;
    state.steerQueue = [];
    state.pendingPrompts = [];
    state.queue.push({ type: 'session_closed' });
    state.queue.end();
  }

  private async activateLiveConversation(
    conn: AcpConnectionLike,
    sessionId: string,
  ): Promise<void> {
    try {
      await conn.extMethod(LIVE_CONVERSATION_METHOD, {
        sessionId,
        active: true,
      });
      this.proactiveSpeak = true;
    } catch {
      // Not a qwen agent (or an older one) — stay off, speak-to-user
      // simply never arrives.
      // qwen のエージェントでない（または古い）場合は無効のままにする。speak-to-user が届かないだけである。
    }
  }

  // 【補足】エージェントから呼ばれるクライアント側ハンドラ群を作る。requestPermission は Promise を
  // すぐには解決せず、resolve を保留（park）してユーザーの音声回答を待つ。
  // `as unknown as Client` は、SDK の Client 型の全メソッドを実装していないため型チェックを回避する二重キャスト。
  private buildClient(): Client {
    return {
      sessionUpdate: async (params: unknown) => {
        this.onSessionUpdate(params);
      },
      requestPermission: async (params: unknown) =>
        new Promise((resolve) => {
          this.onRequestPermission(params, resolve);
        }),
      extMethod: async (method: string, params: Record<string, unknown>) =>
        this.onExtMethod(method, params),
      extNotification: async () => {},
    } as unknown as Client;
  }

  // 【補足】session/update 通知の処理。
  // - 公開アクティビティ（publicActivity）はタスク UI 用に push する
  // - agent_message_chunk: 前景の回答チャンクだけを turnBuffer に蓄積する（上限超過時は末尾を残す）
  // - tool_call: ツール開始を 'progress' イベントにする
  private onSessionUpdate(params: unknown): void {
    if (!isRecord(params)) return;
    const sessionId = params['sessionId'];
    if (typeof sessionId !== 'string') return;
    const state = this.sessions.get(sessionId);
    if (!state || state.closed) return;
    const update = isRecord(params['update']) ? params['update'] : {};
    const kind = update['sessionUpdate'];
    const activity = publicActivity(update, state.activeJobRef);
    if (activity) state.queue.push(activity);
    if (kind === 'agent_message_chunk') {
      const content = isRecord(update['content']) ? update['content'] : {};
      const text = content['text'];
      // Discrete/background frames (status prose, the background turn's own
      // reply) are transcript activities, never the foreground job's answer.
      // 個別／バックグラウンドのフレーム（状況説明の文章や、バックグラウンドターン自身の返答）は
      // 記録用のアクティビティであり、前景ジョブの回答では決してない。
      const meta = isRecord(update['_meta']) ? update['_meta'] : {};
      const isAnswerChunk =
        meta['qwenDiscreteMessage'] !== true &&
        meta['backgroundTurn'] === undefined;
      if (
        typeof text === 'string' &&
        activity?.kind === 'message' &&
        isAnswerChunk
      ) {
        state.turnBuffer = `${state.turnBuffer}${stripControlSequences(text)}`;
        if (state.turnBuffer.length > MAX_DETAIL_CHARS) {
          state.turnBuffer = tailSlice(state.turnBuffer, MAX_DETAIL_CHARS);
        }
      }
      return;
    }
    if (kind === 'tool_call') {
      const title = update['title'];
      const summary = typeof title === 'string' ? sanitizeTitleLine(title) : '';
      state.queue.push({
        type: 'progress',
        ...(state.activeJobRef ? { jobRef: state.activeJobRef } : {}),
        summary: summary || 'running a tool',
      });
      return;
    }
    // agent_thought_chunk, a2ui, and anything else
    // an agent dreams up: silently ignored (see header).
    // agent_thought_chunk、a2ui、その他エージェントが考え出すあらゆるもの: 黙って無視する（冒頭参照）。
  }

  // 【補足】session/request_permission（エージェント→クライアントの RPC）の処理。選択肢を分類して
  // 保留し、'permission_request' イベントを発行する。オーケストレーターが音声でユーザーに確認し、
  // respondPermission() で resolve が呼ばれるまで、エージェント側はこの RPC の応答を待ち続ける。
  private onRequestPermission(
    params: unknown,
    resolve: (response: Record<string, unknown>) => void,
  ): void {
    if (!isRecord(params)) {
      resolve({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const sessionId = params['sessionId'];
    const state =
      typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined;
    if (!state || state.closed) {
      resolve({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const rawOptions = Array.isArray(params['options'])
      ? params['options']
      : [];
    const options: PermissionOption[] = [];
    for (const raw of rawOptions) {
      if (!isRecord(raw)) continue;
      const optionId = raw['optionId'];
      if (typeof optionId !== 'string') continue;
      const name = typeof raw['name'] === 'string' ? raw['name'] : undefined;
      const wireKind =
        typeof raw['kind'] === 'string' ? raw['kind'] : undefined;
      const classified = classifyOption(optionId, name, wireKind);
      options.push({
        optionId,
        ...(name ? { label: name } : {}),
        kind: classified.kind,
        ...(classified.escalation ? { escalation: classified.escalation } : {}),
      });
    }
    this.permSeq += 1;
    const requestId = `perm-${this.permSeq}`;
    state.parkedPermissions.set(requestId, {
      resolve,
      options,
    });
    state.queue.push({
      type: 'permission_request',
      ...(state.activeJobRef ? { jobRef: state.activeJobRef } : {}),
      requestId,
      title: describeToolCall(params['toolCall']),
      options,
      payload: params,
    });
  }

  private async onExtMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // The drain handler runs before any unknown-method rejection and can
    // never throw: a -32601 (or a slow reply) would permanently disable
    // the agent's mid-turn queue.
    // drain ハンドラは未知メソッドの拒否より前に実行され、決して例外を投げない。-32601（または遅い応答）は
    // エージェントのターン途中キューを恒久的に無効化してしまうからだ。
    if (method === DRAIN_MID_TURN_QUEUE_METHOD) {
      this.drainObserved = true;
      const sessionId = params['sessionId'];
      const state =
        typeof sessionId === 'string'
          ? this.sessions.get(sessionId)
          : undefined;
      if (!state) return { messages: [], hasQueuedPrompt: false };
      const messages = state.steerQueue.splice(0, DRAIN_BATCH);
      return {
        messages,
        hasQueuedPrompt: state.pendingPrompts.length > 0,
      };
    }
    // 【補足】エージェントからの「ユーザーに話しかけて」要求を 'speak' イベントにする。
    if (method === SPEAK_TO_USER_METHOD) {
      const sessionId = params['callerSessionId'];
      const text = params['message'];
      const state =
        typeof sessionId === 'string'
          ? this.sessions.get(sessionId)
          : undefined;
      if (state && !state.closed && typeof text === 'string') {
        state.queue.push({ type: 'speak', text: stripControlSequences(text) });
      }
      return {};
    }
    throw RequestError.methodNotFound(method);
  }
}

// 【補足】起動コマンドが npx / pnpm / yarn / bunx などのパッケージランナーかを判定する（Windows の .cmd も含む）。
function isPackageRunner(command: string): boolean {
  const executable = basename(command).toLowerCase();
  return new Set([
    'bunx',
    'bunx.exe',
    'npm',
    'npm.cmd',
    'npx',
    'npx.cmd',
    'pnpm',
    'pnpm.cmd',
    'pnpx',
    'pnpx.cmd',
    'yarn',
    'yarn.cmd',
  ]).has(executable);
}

// 【補足】JSON-RPC のエラーはプレーンオブジェクト（{ code, message }）で届くことがあるため、
// Error に変換してメッセージとコードを人が読める形にする（元の値は cause に保持）。
function normalizeInitializeError(name: string, error: unknown): Error {
  if (error instanceof Error) return error;
  if (isRecord(error)) {
    const message = error['message'];
    const code = error['code'];
    if (typeof message === 'string' && message.trim()) {
      const codeSuffix =
        typeof code === 'string' || typeof code === 'number'
          ? ` (code ${String(code)})`
          : '';
      return new Error(
        `acp backend '${name}' failed to initialize: ${message}${codeSuffix}`,
        { cause: error },
      );
    }
  }
  return new Error(
    `acp backend '${name}' failed to initialize: ${String(error)}`,
    { cause: error },
  );
}

// 【補足】認証要求エラーか判定する（JSON-RPC コード -32000、またはメッセージに 'auth' を含む）。
function isAuthRequired(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error['code'] === -32000 ||
      String(error['message'] ?? '')
        .toLowerCase()
        .includes('auth'))
  );
}
