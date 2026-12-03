/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BackendAdaptor implementation that drives a running `qwen serve` daemon
 * over its REST/SSE surface via the official `@qwen-code/sdk` DaemonClient.
 *
 * Notes anchored to daemon behavior this adaptor relies on:
 * - `POST /session/:id/prompt` answers 202 with a `promptId` — that is the
 *   admission receipt the orchestrator's handoff tool returns on.
 * - `agent_message_chunk` / `tool_call` live inside
 *   `session_update.data.update.sessionUpdate`, not as top-level types.
 * - `POST /session/:id/mid-turn-message` hardcodes reject-if-idle, which is
 *   exactly the probe `prompt({steer:true})` needs: accepted means the
 *   instruction joined the running turn, rejected means the session went
 *   idle and a normal prompt is the right fallback.
 * - `permission_resolved.originatorClientId` names the *voter*, so comparing
 *   it against the daemon-issued clientId for the session distinguishes "we
 *   answered" from "someone answered in WebShell". The issued id comes back
 *   on the create/attach response; self-made ids are rejected by the
 *   daemon's client registration guard, so every per-session call echoes
 *   the issued one. Sessions adopted via `session_list` never receive an
 *   issued id, so the adaptor also records every requestId it voted on and
 *   attributes a resolution for one of those to itself.
 *
 * 日本語
 * 起動中の `qwen serve` デーモンを、公式の `@qwen-code/sdk` の DaemonClient を通じて REST/SSE で操作する
 * BackendAdaptor 実装。
 *
 * このアダプターが依存しているデーモンの挙動に関する注意点:
 * - `POST /session/:id/prompt` は `promptId` 付きの 202 を返す。これがオーケストレーターの handoff ツールが
 *   返す「受付済み」の受領証になる。
 * - `agent_message_chunk` / `tool_call` はトップレベルの type ではなく、
 *   `session_update.data.update.sessionUpdate` の中にある。
 * - `POST /session/:id/mid-turn-message` は「アイドルなら拒否」が固定の挙動であり、これはまさに
 *   `prompt({steer:true})` が必要とする探り（probe）になる。受理されれば指示は実行中のターンに合流し、
 *   拒否されればセッションはアイドルになっているので、通常の prompt に切り替えるのが正しい。
 * - `permission_resolved.originatorClientId` は「投票者」を示すので、それをこのセッション用にデーモンが発行した
 *   clientId と比較すれば、「自分たちが答えた」のか「誰かが WebShell で答えた」のかを区別できる。発行された ID は
 *   create/attach の応答で返される。自作の ID はデーモンのクライアント登録ガードで拒否されるため、セッションごとの
 *   呼び出しはすべて発行された ID をそのまま返送する。`session_list` 経由で引き継いだセッションは発行 ID を
 *   受け取らないので、アダプターは自分が投票した requestId もすべて記録し、それらの解決を自分のものとみなす。
 * 【補足】このファイルの役割: 上記のとおり。packages/qwen-live/src/daemon.ts の buildAdaptor() で
 * backend.kind === 'qwen-code' のときに生成される。ACP 版（acp-adaptor.ts）と違い、セッションは
 * 外部の qwen serve デーモン側に存在するので、qwen-live を再起動しても session_list で引き継げる。
 */

import { DaemonClient } from '@qwen-code/sdk';
import { publicActivity } from './public-activity.js';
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

// 【補足】既定のアダプター名（options.name で上書き可能）。
const ADAPTOR_NAME = 'qwen-code';

/** Feature tags this adaptor refuses to run without (all `since: v1`). （これが無ければ動作を拒否する必須機能タグ。すべて `since: v1`） */
// 【補足】preflight() でデーモンの capabilities().features と照合する。`as const` で要素をリテラル型の読み取り専用タプルにしている。
const REQUIRED_FEATURES = [
  'session_create',
  'session_prompt',
  'session_events',
  'session_cancel',
  'session_permission_vote',
  'session_mid_turn_message_mutation',
] as const;

/** Keep receipts and summaries bounded; backends can produce huge turns. （受領証と要約のサイズを制限する。バックエンドは巨大なターンを生成しうるため） */
const MAX_SUMMARY_CHARS = 4_000;
const MAX_DETAIL_CHARS = 48_000;

/**
 * Structural subset of DaemonClient used by this adaptor. Unit tests inject
 * a fake; production passes a real DaemonClient (or omits it to have one
 * constructed from `baseUrl`/`token`).
 *
 * 日本語
 * このアダプターが使う DaemonClient の構造的な部分集合。ユニットテストは偽物を注入し、本番では本物の
 * DaemonClient を渡す（または省略して `baseUrl`/`token` から構築させる）。
 */
export interface DaemonClientLike {
  capabilities(): Promise<{
    features?: readonly string[];
    workspaceCwd?: string;
  }>;
  createOrAttachSession(
    req: Record<string, unknown>,
    clientId?: string,
  ): Promise<{
    sessionId: string;
    hasActivePrompt?: boolean;
    backgroundTurn?: { turnId: string };
    clientId?: string;
  }>;
  listWorkspaceSessions(
    workspaceCwd: string,
    options?: Record<string, unknown>,
  ): Promise<Array<Record<string, unknown>>>;
  promptNonBlocking(
    sessionId: string,
    req: Record<string, unknown>,
    signal?: AbortSignal,
    clientId?: string,
  ): Promise<Record<string, unknown>>;
  subscribeEvents(
    sessionId: string,
    opts?: Record<string, unknown>,
  ): AsyncGenerator<{
    id?: number;
    v: 1;
    type: string;
    data: unknown;
    promptId?: string;
    originatorClientId?: string;
  }>;
  enqueueMidTurnMessage(
    sessionId: string,
    message: string,
    opts?: Record<string, unknown>,
  ): Promise<{ accepted: boolean; messageId?: string }>;
  cancel(sessionId: string, clientId?: string): Promise<void>;
  removePendingPrompt(
    sessionId: string,
    promptId: string,
    opts?: { clientId?: string },
  ): Promise<{ removed: boolean }>;
  respondToSessionPermission(
    sessionId: string,
    requestId: string,
    response: Record<string, unknown>,
    clientId?: string,
  ): Promise<boolean>;
  uploadSessionAttachment(
    sessionId: string,
    data: Blob,
    name: string,
    mimeType: string,
    opts?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  updateSessionMetadata(
    sessionId: string,
    metadata: { displayName?: string },
    clientId?: string,
  ): Promise<{ displayName?: string }>;
}

// 【補足】アダプターの設定。daemon.ts の buildAdaptor() が config.ts のバックエンド定義から組み立てる。
export interface QwenCodeAdaptorOptions {
  /** qwen serve base URL, e.g. `http://127.0.0.1:4170`. （qwen serve のベース URL） */
  baseUrl: string;
  token?: string;
  /** Default cwd for new sessions; falls back to the daemon's workspaceCwd. （新規セッションの既定 cwd。無ければデーモンの workspaceCwd） */
  defaultCwd?: string;
  /** Stable client identity used for permission-vote attribution. （権限投票の帰属判定に使う安定したクライアント ID） */
  clientId?: string;
  /**
   * Backend name (what the voice model sees in session_list). Defaults to
   * 'qwen-code'; a configured name lets two qwen-code backends coexist
   * without colliding in the registry's byName map or the scoped-id keys.
   *
   * 日本語
   * バックエンド名（音声モデルが session_list で見るもの）。既定は 'qwen-code'。名前を設定すると、
   * 2 つの qwen-code バックエンドがレジストリの byName マップやスコープ付き ID のキーで衝突せずに共存できる。
   */
  name?: string;
  /** Injection seam for unit tests. （ユニットテスト用の差し込み口） */
  client?: DaemonClientLike;
}

// 【補足】セッションごとの追跡状態（デーモン側の状態を SSE イベントから推定・同期したもの）。
interface SessionState {
  busy: boolean;
  activeJobRef?: string;
  /** Turn id of the admitted automatic background execution, if observed. （観測された場合、受け付けられた自動バックグラウンド実行のターン ID） */
  backgroundTurnId?: string;
  /** Daemon-issued client id for this session; echoed on every call. （このセッション用にデーモンが発行したクライアント ID。すべての呼び出しで返送する） */
  clientId?: string;
  /** Accumulated assistant text for the current turn. （現在のターンで蓄積したアシスタントのテキスト） */
  turnBuffer: string;
  /** Options captured per pending permission request, for decision mapping. （保留中の権限要求ごとに記録した選択肢。回答を optionId に対応付けるため） */
  permissionOptions: Map<string, readonly PermissionOption[]>;
  /**
   * Permission requestIds this adaptor voted on. Sessions adopted via
   * session_list carry no daemon-issued clientId, so originator comparison
   * alone can never attribute our own vote — this set is the fallback.
   * Entries are removed when the request resolves.
   *
   * 日本語
   * このアダプターが投票した権限要求の requestId。session_list 経由で引き継いだセッションはデーモン発行の
   * clientId を持たないので、投票者の比較だけでは自分の票を判別できない。このセットがその代替手段である。
   * 要求が解決されるとエントリは削除される。
   */
  ownVotes: Set<string>;
  closed: boolean;
}

// 【補足】以下 isRecord〜sanitizeTitleLine は adaptor-utils.ts とほぼ同じ内容のローカルコピー
// （このファイルは adaptor-utils.ts を import していない）。isRecord は「普通のオブジェクト」かの型ガード。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Map one wire permission option to the adaptor's kind + escalation.
 *
 * qwen serve stamps every option with the ACP structured `kind`
 * (`allow_once` | `allow_always` | `reject_once` | `reject_always` — see
 * `toPermissionOptions` in packages/cli acp-integration/permissionUtils.ts);
 * that is authoritative when present. An unknown structured kind fails
 * closed to 'other'. The word heuristics run only when the backend omitted
 * the field entirely.
 *
 * 日本語
 * ワイヤ上の権限選択肢 1 つを、アダプターの kind と escalation（許可の範囲）に対応付ける。
 *
 * qwen serve はすべての選択肢に ACP の構造化された `kind`（`allow_once` | `allow_always` |
 * `reject_once` | `reject_always`。packages/cli の acp-integration/permissionUtils.ts にある
 * `toPermissionOptions` を参照）を付与しており、存在する場合はそれを正とする。未知の構造化 kind は
 * 安全側に倒して 'other' とする。単語ヒューリスティックはバックエンドがフィールドを完全に省略した
 * 場合にのみ実行される。
 * 【補足】ACP 版（adaptor-utils.ts の classifyOption）はヒューリスティックを廃止して常に 'other' を返すが、
 * こちらは optionId と name に含まれる単語から推定する処理が残っている。
 */
function classifyOption(
  optionId: string,
  name: string | undefined,
  wireKind: string | undefined,
): { kind: PermissionOptionKind; escalation?: 'once' | 'always' } {
  switch (wireKind) {
    case 'allow_once':
      return { kind: 'proceed', escalation: 'once' };
    case 'allow_always':
      return { kind: 'proceed', escalation: 'always' };
    case 'reject_once':
      return { kind: 'reject', escalation: 'once' };
    case 'reject_always':
      return { kind: 'reject', escalation: 'always' };
    default:
      break;
  }
  // Fail closed: a structured kind we do not understand must not be votable
  // through a bare "allow"/"deny".
  // 安全側に倒す: 理解できない構造化 kind は、単なる「許可」「拒否」の音声で投票できてはならない。
  if (wireKind !== undefined) return { kind: 'other' };
  // Fallback for backends that omit the structured kind. Snake/kebab ids
  // ("proceed_once") must split into words — `\b` treats an underscore as a
  // word character and would never match inside them.
  // 構造化 kind を省略するバックエンド向けの代替処理。スネーク／ケバブ形式の ID（"proceed_once"）は
  // 単語に分割しなければならない。`\b`（単語境界）はアンダースコアを単語文字として扱うため、
  // そのままでは内部で一致しない。
  const haystack = `${optionId} ${name ?? ''}`
    .toLowerCase()
    .replace(/[_-]/g, ' ');
  const escalation = /\balways\b/.test(haystack)
    ? ('always' as const)
    : /\bonce\b/.test(haystack)
      ? ('once' as const)
      : undefined;
  // Word boundaries matter: a bare /no/ would match inside "notify" and
  // misroute an allow vote to a reject option.
  // 単語境界が重要: 単なる /no/ だと "notify" の中に一致し、許可の票を拒否の選択肢に誤って振り分けてしまう。
  if (/\b(allow|proceed|approve|yes|accept)\b/.test(haystack)) {
    return { kind: 'proceed', ...(escalation ? { escalation } : {}) };
  }
  if (/\b(deny|reject|refuse|no|cancel)\b/.test(haystack)) {
    return { kind: 'reject', ...(escalation ? { escalation } : {}) };
  }
  return { kind: 'other' };
}

/**
 * The narrowest option of the wanted kind. A bare voice "allow" must take
 * the one-shot grant, never persist an always-allow rule (serve offers
 * [proceed_always_project, proceed_always_user, proceed_once, cancel] —
 * first-match would pick the project-wide rule).
 *
 * 日本語
 * 指定した kind の中で最も範囲の狭い選択肢を返す。音声で単に「許可」と言われたら 1 回限りの許可を選び、
 * 常時許可ルールを永続化してはならない（serve は [proceed_always_project, proceed_always_user,
 * proceed_once, cancel] を提示するので、最初に一致したものを選ぶとプロジェクト全体のルールを選んでしまう）。
 */
function pickLeastEscalating(
  options: readonly PermissionOption[],
  wanted: PermissionOptionKind,
): PermissionOption | undefined {
  const rank = (option: PermissionOption): number =>
    option.escalation === 'once' ? 0 : option.escalation === undefined ? 1 : 2;
  let best: PermissionOption | undefined;
  for (const candidate of options) {
    if (candidate.kind !== wanted) continue;
    if (best === undefined || rank(candidate) < rank(best)) best = candidate;
  }
  return best;
}

/**
 * Compose the human-readable permission title. Control sequences are
 * stripped (the title flows verbatim into the spoken ask and keys the
 * broker's standing rule — raw ESC/OSC bytes must not reach speech or
 * anchor a trust grant), but NOT truncated to the first line: the
 * standing-rule key must span the whole command.
 *
 * 日本語
 * 人間が読める権限要求のタイトルを組み立てる。制御シーケンスは除去する（タイトルは音声の問いかけに
 * そのまま流れ、ブローカーの常設ルールのキーにもなる。生の ESC/OSC バイトが音声に届いたり、
 * 信頼付与の根拠になったりしてはならない）。ただし先頭行への切り詰めは「しない」。
 * 常設ルールのキーはコマンド全体を含まなければならないからだ。
 */
function describeToolCall(toolCall: unknown): string {
  if (!isRecord(toolCall)) return 'a tool call';
  const name = typeof toolCall['name'] === 'string' ? toolCall['name'] : '';
  const command =
    typeof toolCall['command'] === 'string' ? toolCall['command'] : '';
  const title = typeof toolCall['title'] === 'string' ? toolCall['title'] : '';
  const detail = stripControlSequences(command || title);
  if (name && detail) return `${name}: ${detail}`;
  return name || detail || 'a tool call';
}

/**
 * Remove terminal control sequences without the first-line cut that
 * sanitizeTitleLine applies — the permission key needs the whole command.
 * Mirrors the same sequence families (OSC, CSI, SS2/SS3/DCS, C0/DEL/C1).
 *
 * 日本語
 * 端末制御シーケンスを除去する。sanitizeTitleLine と違い先頭行への切り詰めは行わない
 * （権限のキーにはコマンド全体が必要なため）。対象とするシーケンスの種類は同じ
 * （OSC、CSI、SS2/SS3/DCS、C0/DEL/C1）。
 */
function stripControlSequences(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[NOP]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ')
  );
}

/**
 * Slice the last `max` UTF-16 units, snapping the cut off a split surrogate
 * pair: a cut landing between the halves would lead with a lone low
 * surrogate that renders/speaks as U+FFFD.
 *
 * 日本語
 * 末尾から `max` 個の UTF-16 コード単位を切り出す。サロゲートペアの途中で切れる場合は位置をずらす。
 * ペアの間で切れると、先頭が単独の下位サロゲートになり、U+FFFD（置換文字）として表示・読み上げされるため。
 */
function tailSlice(text: string, max: number): string {
  let start = text.length - max;
  const unit = text.charCodeAt(start);
  if (unit >= 0xdc00 && unit <= 0xdfff) start += 1;
  return text.slice(start);
}

// 【補足】前後の空白を除き、max を超えたら末尾側を残して先頭に「…」を付ける。
function clampTail(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `…${tailSlice(trimmed, max)}`;
}

/**
 * One clean line for a tool-call title: first line only, terminal control
 * sequences stripped. Minimal inline of core's stripTerminalControlSequences
 * (packages/core utils/terminalSafe.ts) — the monolith's voice consumer
 * applied the same guard before titles reached the realtime model
 * (live-session-coordinator.ts), and neither acp-bridge nor the daemon
 * sanitizes upstream.
 *
 * 日本語
 * ツール呼び出しのタイトルを 1 行のきれいな文字列にする。先頭行のみを使い、端末制御シーケンスを除去する。
 * core の stripTerminalControlSequences（packages/core の utils/terminalSafe.ts）を最小限インライン化したもの。
 * 一体型（monolith）時代の音声側の利用者も、タイトルがリアルタイムモデルに届く前に同じガードを
 * 適用していた（live-session-coordinator.ts）。acp-bridge もデーモンも上流ではサニタイズしない。
 */
function sanitizeTitleLine(title: string): string {
  const firstLine = title.split(/\r?\n/, 1)[0] ?? '';
  return (
    firstLine
      // OSC: ESC ] ... (BEL | ST)
      // （OSC: オペレーティングシステムコマンド。ESC ] で始まり BEL か ST で終わる）
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      // CSI: ESC [ params intermediates final
      // （CSI: 制御シーケンス導入子。ESC [ に続くパラメータ・中間バイト・終端バイト）
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      // SS2/SS3/DCS leaders
      // （SS2/SS3/DCS の先頭部分）
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[NOP]/g, '')
      // Remaining C0 controls + DEL + C1 controls
      // （残りの C0 制御文字 + DEL + C1 制御文字を空白に置換）
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
      .trim()
  );
}

// 【補足】qwen serve 用の BackendAdaptor 実装。ACP 版と違い、ターンの待ち行列やステアリングの
// 実処理はデーモン側が持つので、このクラスは主に (1) REST 呼び出しの組み立て、(2) SSE イベントの
// BackendEvent への正規化（normalize()）、(3) busy / activeJobRef などの最小限の状態追跡を行う。
export class QwenCodeAdaptor implements BackendAdaptor {
  readonly name: string;

  private readonly client: DaemonClientLike;
  private readonly options: QwenCodeAdaptorOptions;
  private readonly sessions = new Map<string, SessionState>();
  /** Every cwd sessions were created in; listSessions unions across them. （セッションを作成したすべての cwd。listSessions はそれらを横断して合算する） */
  private readonly sessionCwds = new Set<string>();
  private workspaceCwd: string | undefined;

  constructor(options: QwenCodeAdaptorOptions) {
    this.options = options;
    this.name = options.name ?? ADAPTOR_NAME;
    this.client =
      options.client ??
      (new DaemonClient({
        baseUrl: options.baseUrl,
        ...(options.token ? { token: options.token } : {}),
      }) as unknown as DaemonClientLike);
  }

  capabilities(): BackendCapabilities {
    return {
      steering: 'native',
      imageInput: true,
      permissionForwarding: true,
      // Session-to-session messaging (proactive speak) is milestone M3.
      // セッション間メッセージング（能動的な発話）はマイルストーン M3 で対応予定。
      proactiveSpeak: false,
      sessionList: true,
      eventDelivery: 'stream',
    };
  }

  // 【補足】デーモンの capabilities を取得し、必須機能がすべてあるか確認する。到達不能・HTTP エラー・
  // 機能不足のそれぞれで、運用者が対処しやすい具体的なエラーメッセージを投げる。
  // `Awaited<ReturnType<...>>` は「メソッドの戻り値の Promise を剥がした型」を表す型演算。
  async preflight(): Promise<void> {
    let caps: Awaited<ReturnType<DaemonClientLike['capabilities']>>;
    try {
      caps = await this.client.capabilities();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const status =
        isRecord(error) && typeof error['status'] === 'number'
          ? error['status']
          : undefined;
      if (status !== undefined) {
        // The daemon answered — it is running but refused the request.
        // A "start it" hint would send the operator hunting for a daemon
        // that already exists.
        // デーモンは応答した（起動しているがリクエストを拒否した）。「起動して」というヒントを出すと、
        // 運用者は既に存在するデーモンを探し回ることになってしまう。
        throw new Error(
          `qwen serve at ${this.options.baseUrl} responded with HTTP ` +
            `${status} and refused the request: ${detail}. ` +
            'Check the auth token and base URL.',
        );
      }
      throw new Error(
        `qwen serve is not reachable at ${this.options.baseUrl}: ` +
          `${detail}. ` +
          'Start it with `qwen serve` before launching qwen-live.',
      );
    }
    const features = new Set(caps.features ?? []);
    const missing = REQUIRED_FEATURES.filter((f) => !features.has(f));
    if (missing.length > 0) {
      throw new Error(
        `qwen serve at ${this.options.baseUrl} is missing required ` +
          `capabilities: ${missing.join(', ')}. Upgrade qwen-code.`,
      );
    }
    this.workspaceCwd = caps.workspaceCwd;
  }

  // 【補足】デーモンにセッションを作成（または既存に接続）し、発行された clientId を記録する。
  // label が指定されていればデーモン側の displayName に反映する。
  async createSession(opts?: {
    cwd?: string;
    label?: string;
  }): Promise<BackendHandle> {
    const cwd = opts?.cwd ?? this.options.defaultCwd ?? this.workspaceCwd;
    const session = await this.client.createOrAttachSession(
      {
        ...(cwd !== undefined ? { workspaceCwd: cwd } : {}),
        sessionScope: 'thread',
        sourceType: 'qwen-live',
      },
      this.options.clientId,
    );
    if (cwd !== undefined) this.sessionCwds.add(cwd);
    const state = this.trackSession(session.sessionId, {
      busy: session.hasActivePrompt === true,
      backgroundTurnId: session.backgroundTurn?.turnId,
      // The daemon issues the authoritative per-client id on create/attach;
      // every later call for this session must echo it (a self-made id is
      // rejected by the daemon's client registration guard). Older daemons
      // omit it — those calls stay anonymous.
      // デーモンは create/attach 時に正式なクライアントごとの ID を発行する。このセッションに対する以降の
      // 呼び出しはすべてそれを返送しなければならない（自作の ID はデーモンのクライアント登録ガードで
      // 拒否される）。古いデーモンは ID を省略するので、その場合の呼び出しは匿名のままになる。
      ...(typeof session.clientId === 'string'
        ? { clientId: session.clientId }
        : {}),
    });
    if (opts?.label !== undefined) {
      // The daemon session's displayName is what listSessions (here and in
      // every other client) reports back — the requested label is useless
      // unless it is applied to the daemon session itself.
      // デーモンセッションの displayName が、listSessions（ここでも他のすべてのクライアントでも）で
      // 報告されるものである。要求されたラベルは、デーモンセッション自体に適用しなければ意味がない。
      await this.client.updateSessionMetadata(
        session.sessionId,
        { displayName: opts.label },
        state.clientId,
      );
    }
    return { id: session.sessionId, adaptor: this.name };
  }

  // 【補足】既定 cwd とこれまでセッションを作成した cwd ごとにデーモンのセッション一覧を取得し、
  // sessionId で重複を除いて返す。追跡中のセッションはローカル状態を、未追跡なら応答の hasActivePrompt を使う。
  async listSessions(): Promise<SessionSummary[]> {
    const defaultCwd = this.options.defaultCwd ?? this.workspaceCwd;
    const cwds = new Set<string>();
    if (defaultCwd !== undefined) cwds.add(defaultCwd);
    for (const cwd of this.sessionCwds) cwds.add(cwd);
    const summaries = new Map<string, SessionSummary>();
    for (const cwd of cwds) {
      // The daemon catalog accumulates sessions from every client and the
      // SDK defaults to a 20-row first page; 1000 is the server-side clamp.
      // デーモンのカタログはあらゆるクライアントのセッションを蓄積しており、SDK の既定では最初のページが
      // 20 行である。1000 はサーバー側の上限値。
      const sessions = await this.client.listWorkspaceSessions(cwd, {
        pageSize: 1000,
      });
      for (const raw of sessions) {
        const sessionId = raw['sessionId'];
        if (typeof sessionId !== 'string' || summaries.has(sessionId)) {
          continue;
        }
        const tracked = this.sessions.get(sessionId);
        const label = raw['displayName'];
        const hasActivePrompt = raw['hasActivePrompt'];
        summaries.set(sessionId, {
          handle: { id: sessionId, adaptor: this.name },
          ...(typeof label === 'string' ? { label } : {}),
          cwd,
          state: tracked
            ? tracked.closed
              ? ('closed' as const)
              : tracked.busy
                ? ('busy' as const)
                : ('idle' as const)
            : // Untracked (e.g. after a qwen-live restart): the wire record
              // itself says whether a prompt is running.
              // （未追跡の場合（qwen-live 再起動後など）は、ワイヤ上のレコード自体が実行中かを示す）
              typeof hasActivePrompt === 'boolean'
              ? hasActivePrompt
                ? ('busy' as const)
                : ('idle' as const)
              : ('unknown' as const),
        });
      }
    }
    return [...summaries.values()];
  }

  // 【補足】ターンの投入。
  // 1. steer 指定で実行中（前景ジョブあり）かつ画像なしなら、mid-turn-message で実行中ターンへの合流を試みる
  // 2. 合流できなければ（ターンが終わった、400 で長すぎる等）通常の prompt として投入する（デーモン側で待ち行列に入る）
  // 3. 画像は事前に添付ファイルとしてアップロードし、参照に置き換える（buildPromptBlocks）
  // 4. キュー満杯（503 / DaemonPendingPromptLimitError）は rejected
  async prompt(
    handle: BackendHandle,
    blocks: readonly ContentBlock[],
    opts?: { steer?: boolean },
  ): Promise<PromptReceipt> {
    const state = this.trackSession(handle.id);

    // A background-only busy session (busy seeded by a snapshot or observed
    // background turn, with no foreground job) can never confirm a steer: the
    // background turn's terminal is dropped by design, so a "joined" job
    // would wait forever. Fall through and queue the handoff as a full
    // prompt behind the background turn instead.
    //
    // 日本語
    // バックグラウンドだけで busy なセッション（スナップショットや観測したバックグラウンドターンで busy に
    // なったが、前景ジョブがない）では、ステアリングを確定できない。バックグラウンドターンの終端は設計上
    // 捨てられるので、「合流した」ジョブは永遠に待つことになる。代わりに処理を下へ進め、handoff を
    // バックグラウンドターンの後ろに完全なプロンプトとして積む。
    const backgroundOnlyBusy =
      state.busy &&
      state.activeJobRef === undefined &&
      state.backgroundTurnId !== undefined;

    if (opts?.steer && state.busy && !backgroundOnlyBusy) {
      // Mid-turn injection is text-only on the wire; a handoff carrying
      // image attachments must go through a full prompt so the images are
      // not silently dropped — the fall-through below queues it as the
      // session's next turn.
      // ターン途中の注入は、ワイヤ上ではテキストのみ。画像添付を含む handoff は、画像が黙って捨てられない
      // よう完全なプロンプトを通さなければならない。下の後続処理がそれをセッションの次のターンとして積む。
      const hasImages = blocks.some((block) => block.type === 'image');
      if (!hasImages) {
        const message = blocks
          .filter(
            (block): block is Extract<ContentBlock, { type: 'text' }> =>
              block.type === 'text',
          )
          .map((block) => block.text)
          .join('\n\n');
        let steered: { accepted: boolean; messageId?: string } | undefined;
        try {
          steered = await this.client.enqueueMidTurnMessage(
            handle.id,
            message,
            state.clientId !== undefined ? { clientId: state.clientId } : {},
          );
        } catch (error) {
          // The mid-turn route 400s on over-long messages; the identical
          // payload is admissible as a queued full prompt, so fall through
          // instead of failing the handoff. Anything else is a real error.
          // ターン途中ルートは長すぎるメッセージに 400 を返す。同じ内容でも待ち行列の完全なプロンプトとしては
          // 受け付けられるので、handoff を失敗させず後続処理へ進む。それ以外は本物のエラー。
          if (!(isRecord(error) && error['status'] === 400)) throw error;
        }
        if (steered?.accepted) {
          return {
            status: 'accepted',
            joinedActiveTurn: true,
            ...(steered.messageId
              ? { joinedMessageId: steered.messageId }
              : {}),
            ...(!steered.messageId && state.activeJobRef !== undefined
              ? { jobRef: state.activeJobRef }
              : {}),
            note: 'joined the currently running task',
          };
        }
      }
      // Either the turn ended between our busy check and the injection, or
      // the payload needs a full prompt: fall through — that is exactly the
      // "queued as the next turn" tier.
      // busy の確認と注入の間にターンが終わったか、内容が完全なプロンプトを必要とするかのどちらか。
      // 後続処理へ進む。それがまさに「次のターンとして待機」の段階である。
    }

    const prompt = await this.buildPromptBlocks(handle.id, blocks);
    let accepted: Record<string, unknown>;
    try {
      accepted = await this.client.promptNonBlocking(
        handle.id,
        { prompt },
        undefined,
        state.clientId,
      );
    } catch (error) {
      // Queue-full comes in two shapes: DaemonHttpError carries a top-level
      // 503 status; the SDK's client-side guard throws
      // DaemonPendingPromptLimitError (no status field).
      // キュー満杯は 2 通りの形で届く。DaemonHttpError はトップレベルに 503 の status を持ち、SDK の
      // クライアント側ガードは DaemonPendingPromptLimitError（status フィールドなし）を投げる。
      if (
        isRecord(error) &&
        (error['status'] === 503 ||
          error['name'] === 'DaemonPendingPromptLimitError')
      ) {
        return {
          status: 'rejected',
          note: 'the session is busy and its queue is full; wait or stop the current task first',
        };
      }
      throw error;
    }
    const promptId = accepted['promptId'];
    const jobRef = typeof promptId === 'string' ? promptId : undefined;
    // Only advance activeJobRef when this prompt actually starts the
    // session's turn: a busy-session fallback (image steer, over-long text
    // 400) queues behind the running turn, and overwriting the ref here
    // would make a later accepted steer report the QUEUED prompt's id as
    // the running turn's jobRef. pending_prompt_started establishes it
    // when the queued prompt eventually runs.
    //
    // 日本語
    // このプロンプトが実際にセッションのターンを開始する場合にだけ activeJobRef を進める。busy なセッションでの
    // 代替経路（画像付きステアリング、長すぎるテキストの 400）は実行中ターンの後ろに積まれるので、ここで ref を
    // 上書きすると、後で受理されたステアリングが「待機中の」プロンプトの ID を実行中ターンの jobRef として
    // 報告してしまう。待機中のプロンプトが最終的に実行されたときに pending_prompt_started がそれを設定する。
    const wasBusy = state.busy;
    state.busy = true;
    if (!wasBusy && jobRef !== undefined) state.activeJobRef = jobRef;
    return {
      status: opts?.steer ? 'queued' : 'accepted',
      ...(jobRef !== undefined ? { jobRef } : {}),
      ...(opts?.steer
        ? { note: 'queued as the next task in that session' }
        : {}),
    };
  }

  // 【補足】async *（非同期ジェネレータ）でデーモンの SSE を購読し、normalize() で変換したイベントを
  // yield する。session_closed を出したら終了する。ACP 版と違い独自のキューは持たず、SDK のストリームを直接中継する。
  async *events(
    handle: BackendHandle,
    opts?: { signal?: AbortSignal },
  ): AsyncIterable<BackendEvent> {
    const state = this.trackSession(handle.id);
    const stream = this.client.subscribeEvents(handle.id, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(state.clientId !== undefined ? { clientId: state.clientId } : {}),
    });
    for await (const envelope of stream) {
      const events = this.normalize(state, envelope);
      for (const event of events) {
        yield event;
        if (event.type === 'session_closed') return;
      }
    }
  }

  isBusy(handle: BackendHandle): boolean {
    return this.sessions.get(handle.id)?.busy === true;
  }

  async cancel(handle: BackendHandle): Promise<void> {
    await this.client.cancel(handle.id, this.sessions.get(handle.id)?.clientId);
  }

  // 【補足】jobRef（= promptId）をデーモンの pending-prompts から削除する（DELETE /session/:id/pending-prompts/:promptId）。
  // SDK の説明によれば、待機中なら破棄、実行中のプロンプトならキャンセルが走る。見つかれば 'stopping'
  // （実際の終了は後続の SSE イベントで通知）、見つからなければ 'not_found'。
  // 呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts のタスク停止処理。
  async cancelJob(
    handle: BackendHandle,
    jobRef: string,
  ): Promise<CancelJobResult> {
    const state = this.sessions.get(handle.id);
    if (handle.adaptor !== this.name || !state || state.closed)
      return 'not_found';
    const result = await this.client.removePendingPrompt(handle.id, jobRef, {
      ...(state.clientId ? { clientId: state.clientId } : {}),
    });
    return result.removed ? 'stopping' : 'not_found';
  }

  // 【補足】ユーザーの音声回答をデーモンへの権限投票に変換して送る。最も範囲の狭い選択肢を選ぶ。
  // デーモンが false を返したら、他のクライアントが先に解決済み（'already_resolved'）。
  async respondPermission(
    handle: BackendHandle,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<'delivered' | 'already_resolved'> {
    const state = this.trackSession(handle.id);
    const options = state.permissionOptions.get(requestId) ?? [];
    let response: Record<string, unknown>;
    if (decision === 'cancel') {
      response = { outcome: { outcome: 'cancelled' } };
    } else {
      const wanted: PermissionOptionKind =
        decision === 'allow' ? 'proceed' : 'reject';
      const option = pickLeastEscalating(options, wanted);
      response = option
        ? { outcome: { outcome: 'selected', optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    }
    // Record the vote BEFORE the HTTP round-trip: the daemon publishes the
    // SSE permission_resolved before the vote response returns, so waiting
    // for `delivered` can lose the race against our own event pump — and on
    // adopted sessions the own-vote record is the only byUs signal.
    // HTTP の往復より「前に」票を記録する。デーモンは投票応答を返す前に SSE の permission_resolved を
    // 発行するので、`delivered` を待っていると自分のイベントポンプとの競争に負けることがある。また
    // 引き継いだセッションでは、自分の投票記録が byUs を判定する唯一の手がかりである。
    state.ownVotes.add(requestId);
    let delivered: boolean;
    try {
      delivered = await this.client.respondToSessionPermission(
        handle.id,
        requestId,
        response,
        state.clientId,
      );
    } catch (error) {
      state.ownVotes.delete(requestId);
      throw error;
    }
    if (delivered) {
      state.permissionOptions.delete(requestId);
    } else {
      // Someone else settled it first; our vote did not count.
      // 他の誰かが先に決着させたので、自分の票は数えられなかった。
      state.ownVotes.delete(requestId);
    }
    return delivered ? 'delivered' : 'already_resolved';
  }

  // 【補足】ローカルの追跡状態を捨てるだけ。デーモン側のセッションは通話終了後も動き続ける。
  async close(): Promise<void> {
    this.sessions.clear();
  }

  // -- internals -----------------------------------------------------------
  // （以下は内部実装）

  // 【補足】セッション状態を取得（無ければ作成）し、seed で渡された値（busy / clientId / backgroundTurnId）を反映する。
  // `Partial<Pick<SessionState, ...>>` は「SessionState から指定プロパティだけを取り出し、すべて省略可能にした型」。
  private trackSession(
    sessionId: string,
    seed?: Partial<
      Pick<SessionState, 'busy' | 'clientId' | 'backgroundTurnId'>
    >,
  ): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        busy: seed?.busy ?? false,
        turnBuffer: '',
        permissionOptions: new Map(),
        ownVotes: new Set(),
        closed: false,
      };
      this.sessions.set(sessionId, state);
    } else if (seed?.busy !== undefined) {
      state.busy = seed.busy;
    }
    if (seed && 'backgroundTurnId' in seed) {
      state.backgroundTurnId = seed.backgroundTurnId;
    }
    if (seed?.clientId !== undefined) state.clientId = seed.clientId;
    return state;
  }

  private async buildPromptBlocks(
    sessionId: string,
    blocks: readonly ContentBlock[],
  ): Promise<Array<Record<string, unknown>>> {
    const prompt: Array<Record<string, unknown>> = [];
    for (const block of blocks) {
      if (block.type === 'text') {
        prompt.push({ type: 'text', text: block.text });
        continue;
      }
      // Image: upload as a session attachment and reference it, so the
      // prompt body stays small and the daemon owns the bytes.
      // 画像: セッションの添付ファイルとしてアップロードして参照する。そうすればプロンプト本体は小さいままで、
      // バイト列はデーモンが所有する。
      const reference = await this.client.uploadSessionAttachment(
        sessionId,
        new Blob([block.data as BlobPart], { type: block.mimeType }),
        block.name ?? 'attachment',
        block.mimeType,
      );
      prompt.push(reference);
    }
    return prompt;
  }

  // 【補足】デーモンの SSE エンベロープ 1 件を 0 個以上の BackendEvent に変換し、同時に状態を更新する。
  // 主な対応:
  // - mid_turn_message_injected → turn_joined（ステアリングの合流確認）
  // - pending_prompt_started → turn_started
  // - session_update → activity / progress（回答テキストは turnBuffer に蓄積）
  // - turn_complete → turn_complete（stopReason が cancelled なら turn_error）
  // - turn_error / prompt_cancelled → turn_error
  // - permission_request / permission_resolved → 同名のイベント（byUs を判定）
  // - session_died / session_closed → session_closed
  // バックグラウンドターン（自動実行）のイベントは前景ジョブの状態を汚さないよう慎重に除外している。
  private normalize(
    state: SessionState,
    envelope: {
      type: string;
      data: unknown;
      promptId?: string;
      originatorClientId?: string;
    },
  ): BackendEvent[] {
    const data = isRecord(envelope.data) ? envelope.data : {};
    switch (envelope.type) {
      case 'mid_turn_message_injected': {
        const jobRef = envelope.promptId;
        if (!jobRef || !Array.isArray(data['messageIds'])) return [];
        // A background turn's drain names the background turnId, which no
        // orchestrator job owns: adopting it would latch busy state that the
        // (dropped) background terminal could never release.
        // バックグラウンドターンの drain はバックグラウンドの turnId を名乗るが、それを所有するオーケストレーターの
        // ジョブはない。それを採用すると、（捨てられる）バックグラウンドの終端では決して解除できない
        // busy 状態に固定されてしまう。
        if (jobRef === state.backgroundTurnId) return [];
        if (state.activeJobRef === undefined) {
          state.activeJobRef = jobRef;
          state.busy = true;
          state.turnBuffer = '';
        }
        return data['messageIds'].flatMap((messageId) =>
          typeof messageId === 'string' && messageId
            ? [
                {
                  type: 'turn_joined' as const,
                  messageId,
                  jobRef,
                },
              ]
            : [],
        );
      }
      case 'pending_prompt_started': {
        state.busy = true;
        state.turnBuffer = '';
        const jobRef = envelope.promptId ?? state.activeJobRef;
        if (jobRef !== undefined) state.activeJobRef = jobRef;
        return [
          { type: 'turn_started', ...(jobRef !== undefined ? { jobRef } : {}) },
        ];
      }
      case 'session_update': {
        const update = isRecord(data['update']) ? data['update'] : undefined;
        if (!update) return [];
        // An automatic background turn is never an orchestrator-dispatched
        // job: its stamped updates must not adopt the session's activeJobRef,
        // or its terminal would be reported as that job's completion.
        // 自動のバックグラウンドターンは、オーケストレーターが送出したジョブでは決してない。その印付きの更新で
        // セッションの activeJobRef を採用してはならない。さもないと、その終端がそのジョブの完了として報告されてしまう。
        const updateMeta = isRecord(update['_meta']) ? update['_meta'] : {};
        const backgroundUpdate = updateMeta['backgroundTurn'] !== undefined;
        if (backgroundUpdate && envelope.promptId !== undefined) {
          state.backgroundTurnId = envelope.promptId;
        }
        if (
          state.activeJobRef === undefined &&
          envelope.promptId !== undefined &&
          !backgroundUpdate
        ) {
          state.activeJobRef = envelope.promptId;
          state.busy = true;
          state.turnBuffer = '';
        }
        const kind = update['sessionUpdate'];
        // Background activity is session-level: stamping the background
        // turnId as jobRef would buffer the reply into an unrelated pending
        // submission (or drop it), since no orchestrator job owns that ref.
        // バックグラウンドのアクティビティはセッション単位である。バックグラウンドの turnId を jobRef として付けると、
        // その ref を所有するオーケストレーターのジョブがないため、返答が無関係な待機中の投入にバッファされる
        // （または捨てられる）。
        const activity = publicActivity(
          update,
          backgroundUpdate
            ? undefined
            : (envelope.promptId ?? state.activeJobRef),
        );
        if (kind === 'agent_message_chunk') {
          const content = isRecord(update['content'])
            ? update['content']
            : undefined;
          const text = content?.['text'];
          if (
            typeof text === 'string' &&
            activity?.kind === 'message' &&
            (envelope.promptId === undefined ||
              envelope.promptId === state.activeJobRef)
          ) {
            state.turnBuffer = `${state.turnBuffer}${text}`;
            if (state.turnBuffer.length > MAX_DETAIL_CHARS) {
              state.turnBuffer = tailSlice(state.turnBuffer, MAX_DETAIL_CHARS);
            }
          }
          return activity ? [activity] : [];
        }
        if (kind === 'tool_call') {
          const title = update['title'];
          const summary =
            typeof title === 'string' ? sanitizeTitleLine(title) : '';
          return [
            {
              type: 'progress',
              ...(envelope.promptId !== undefined && !backgroundUpdate
                ? { jobRef: envelope.promptId }
                : {}),
              summary: summary || 'running a tool',
            },
          ];
        }
        return activity ? [activity] : [];
      }
      case 'turn_complete': {
        const jobRef = envelope.promptId ?? state.activeJobRef;
        if (data['backgroundTurn']) {
          // A background turn's terminal is the only frame that can release
          // state the turn itself seeded (attach during the turn, or a
          // mid-turn drain consumed before its start marker was observed).
          // Never touch a foreground job's state.
          // バックグラウンドターンの終端は、そのターン自身が設定した状態（ターン中の attach や、開始マーカーが
          // 観測される前に消費されたターン途中の drain）を解除できる唯一のフレームである。
          // 前景ジョブの状態には決して触れない。
          if (
            state.activeJobRef === undefined ||
            state.activeJobRef === jobRef
          ) {
            state.busy = false;
            state.activeJobRef = undefined;
            state.turnBuffer = '';
          }
          if (state.backgroundTurnId === jobRef) {
            state.backgroundTurnId = undefined;
          }
          return [];
        }
        const active =
          envelope.promptId === undefined || jobRef === state.activeJobRef;
        const detail = active ? state.turnBuffer.trim() : '';
        if (active) {
          state.busy = false;
          state.activeJobRef = undefined;
          state.turnBuffer = '';
        }
        if (data['stopReason'] === 'cancelled') {
          return [{ type: 'turn_error', jobRef, error: 'cancelled' }];
        }
        return [
          {
            type: 'turn_complete',
            ...(jobRef !== undefined ? { jobRef } : {}),
            summary: clampTail(detail, MAX_SUMMARY_CHARS),
            ...(detail ? { detail } : {}),
          },
        ];
      }
      case 'turn_error':
      case 'prompt_cancelled': {
        const jobRef = envelope.promptId ?? state.activeJobRef;
        if (envelope.promptId === undefined || jobRef === state.activeJobRef) {
          state.busy = false;
          state.activeJobRef = undefined;
          state.turnBuffer = '';
        }
        const message = data['message'] ?? data['error'];
        return [
          {
            type: 'turn_error',
            ...(jobRef !== undefined ? { jobRef } : {}),
            error:
              envelope.type === 'prompt_cancelled'
                ? 'cancelled'
                : typeof message === 'string'
                  ? message
                  : 'the task failed',
          },
        ];
      }
      case 'permission_request': {
        const requestId = data['requestId'];
        if (typeof requestId !== 'string') return [];
        const jobRef = envelope.promptId ?? state.activeJobRef;
        const rawOptions = Array.isArray(data['options'])
          ? data['options']
          : [];
        const options: PermissionOption[] = rawOptions.flatMap((raw) => {
          if (!isRecord(raw) || typeof raw['optionId'] !== 'string') return [];
          // Wire shape (ACP PermissionOption): optionId + name + kind.
          // ワイヤ上の形（ACP の PermissionOption）: optionId + name + kind。
          const name =
            typeof raw['name'] === 'string' ? raw['name'] : undefined;
          const wireKind =
            typeof raw['kind'] === 'string' ? raw['kind'] : undefined;
          const classified = classifyOption(raw['optionId'], name, wireKind);
          return [
            {
              optionId: raw['optionId'],
              ...(name !== undefined ? { label: name } : {}),
              kind: classified.kind,
              ...(classified.escalation !== undefined
                ? { escalation: classified.escalation }
                : {}),
            },
          ];
        });
        state.permissionOptions.set(requestId, options);
        return [
          {
            type: 'permission_request',
            ...(jobRef !== undefined ? { jobRef } : {}),
            requestId,
            title: describeToolCall(data['toolCall']),
            options,
            payload: data,
          },
        ];
      }
      case 'permission_resolved':
      case 'permission_already_resolved': {
        const requestId = data['requestId'];
        if (typeof requestId !== 'string') return [];
        state.permissionOptions.delete(requestId);
        // The daemon's originator stamp is authoritative when present:
        // another client (WebShell) can resolve the request while our own
        // vote is still mid-round-trip, and the short-circuit below would
        // otherwise attribute THEIR resolution to us (skipping the spoken
        // ask retraction). ownVotes only covers anonymous resolutions —
        // adopted sessions carry no issued clientId to compare against.
        //
        // 日本語
        // デーモンの投票者（originator）の印は、存在する場合は正とする。自分の票がまだ往復の途中にある間に
        // 別のクライアント（WebShell）が要求を解決することがあり、下の簡易判定だけだと相手の解決を自分のものと
        // みなしてしまう（音声の問いかけの撤回をスキップしてしまう）。ownVotes は匿名の解決だけを扱う。
        // 引き継いだセッションには比較対象となる発行済み clientId がないためである。
        const votedByUs = state.ownVotes.delete(requestId);
        return [
          {
            type: 'permission_resolved',
            requestId,
            byUs:
              envelope.originatorClientId !== undefined
                ? state.clientId !== undefined &&
                  envelope.originatorClientId === state.clientId
                : votedByUs,
          },
        ];
      }
      case 'session_died':
      case 'session_closed': {
        state.closed = true;
        state.busy = false;
        return [{ type: 'session_closed' }];
      }
      default:
        return [];
    }
  }
}
