/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッション 1 つ分の「Mods」（拡張機能が同梱する JS プラグイン）を
// 管理するアダプター。実体は services/mod-session.ts の ModSession で、ここでは ACP 固有の部分を担う:
//   - クライアントの能力宣言（clientCapabilities._meta）から、クライアントが自前で描画する行の種類
//     （AssistantMessage / Thinking）を読み取る（acpModRowSites。acpAgent.ts から呼ばれる）。
//   - クライアントからの「この行を Mod で描き直して」という問い合わせ（askRow）の検証と応答。
//   - Mod のログ行を拡張通知（extNotification）でクライアントへ送る。
//   - 表示翻訳が有効なら AcpDisplayTranslationRows で翻訳してよい行かを認可する。
//   - モデルのストリーミングイベントを Mod のターン（AcpModTurn）に伝える。
// 生成元: Session.ts の installMods()（`AcpModSession.create(...)`、履歴再生の後に呼ばれる）。
import {
  RequestError,
  type ClientCapabilities,
} from '@agentclientprotocol/sdk';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  MOD_ROWS_CLIENT_CAPABILITY,
  type BridgeModRowAnswer,
} from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  StreamEventType,
  type StreamEvent,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import type {
  ModAssistantMessageInput,
  ModRenderSite,
  ModThinkingInput,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../../config/settings.js';
import { ModSession, type ModTurn } from '../../services/mod-session.js';
import {
  displayTranslationTarget,
  drawsTranslatedRows,
  modsWanted,
} from '../../services/display-translation-mod.js';
import { AcpDisplayTranslationRows } from './acp-display-translation-rows.js';

const debugLogger = createDebugLogger('MODS');

// The rows a client may draw, with the kind of each prop a row is asked with.
// クライアントが描画し得る行と、その行を問い合わせるときの各 prop の型の種類。
// 【補足】`Pick<T, K>` は型 T から指定プロパティだけを取り出すユーティリティ型。
// ROW_PROPS は実行時の検証表（prop 名 → typeof の期待値）で、parseAcpModRow がこれを使って
// クライアントから届いた未検証の値を検査する。
type AcpModRow = Pick<
  ModAssistantMessageInput | ModThinkingInput,
  'component' | 'props'
>;
const ROW_PROPS: Record<
  AcpModRow['component'],
  Record<string, 'string' | 'boolean'>
> = {
  AssistantMessage: { text: 'string', isFirstOfReply: 'boolean' },
  Thinking: { text: 'string' },
};

// How long a client's ask waits: for the Mods to load, the rows ahead of it,
// and its own render's 30 seconds.
// クライアントの問い合わせ（ask）が待つ時間: Mod の読み込み、先に並んでいる行、そして自身の描画の 30 秒分を含む。
const ROW_ASK_TIMEOUT_MS = 60_000;

/** The row sites an ACP client says it draws, of those a Mod may rewrite. （Mod が書き換え得る行のうち、ACP クライアントが自分で描画すると宣言した行の種類） */
// 【補足】宣言は `_meta[MOD_ROWS_CLIENT_CAPABILITY]` に配列で入る。配列でなければ空配列。
// ROW_PROPS のキー順で絞り込むため、未知の種類はここで捨てられる。呼び出し元: acpAgent.ts（セッション生成時）。
export function acpModRowSites(
  capabilities: ClientCapabilities | undefined,
): ModRenderSite[] {
  const declared: unknown = capabilities?._meta?.[MOD_ROWS_CLIENT_CAPABILITY];
  return Array.isArray(declared)
    ? (Object.keys(ROW_PROPS) as ModRenderSite[]).filter((site) =>
        declared.includes(site),
      )
    : [];
}

// 【補足】クライアントから届いた行の問い合わせ（component, props）を検証する。
// - component が文字列でなければ不正パラメータエラー（RequestError.invalidParams）。
// - 未知の component なら undefined（Mod の対象外 = 'unhooked' 扱い）。
// - props は ROW_PROPS と同じキー集合・同じ型を厳密に要求し、余分・不足・型違いはエラー。
// `Object.hasOwn` はプロトタイプ経由でない自身のプロパティかを調べる（`__proto__` 等による誤判定を防ぐ）。
// 呼び出し元: AcpModSession.askRow() と Session.ts の askModRow()（Mod 未導入時の判定）。
export function parseAcpModRow(
  component: unknown,
  props: unknown,
): AcpModRow | undefined {
  if (typeof component !== 'string')
    throw RequestError.invalidParams(
      { errorKind: 'invalid_mod_row' },
      'Invalid Mod row component',
    );
  if (!Object.hasOwn(ROW_PROPS, component)) return undefined;
  const site = component as AcpModRow['component'];
  const kinds = ROW_PROPS[site];
  if (
    typeof props !== 'object' ||
    props === null ||
    Array.isArray(props) ||
    Object.keys(props).length !== Object.keys(kinds).length ||
    Object.entries(kinds).some(
      ([key, kind]) =>
        !Object.hasOwn(props, key) ||
        typeof (props as Record<string, unknown>)[key] !== kind,
    )
  )
    throw RequestError.invalidParams(
      { errorKind: 'invalid_mod_row' },
      `Invalid ${component} row props`,
    );
  return {
    component: site,
    props: props as AcpModRow['props'],
  };
}

// Resolves once `promise` settles, or false once `signal` aborts first.
// `promise` が完了したら（true で）解決し、先に `signal` が中断されたら false で解決する。
// 【補足】Promise.race で「本体の完了」と「中断」を競争させる。finally でリスナーを外し、
// 長寿命のシグナルにリスナーが溜まらないようにしている。`let onAbort!:` の `!` は
// 「代入前に使わない」とコンパイラに伝える確定代入アサーション。
// なお promise が reject した場合はその例外がそのまま投げられる（loading は reject しないよう作られている）。
async function settled(
  promise: Promise<unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let onAbort!: () => void;
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise.then(() => true), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** The notification each Mod log line reaches the client with. （Mod のログ 1 行をクライアントへ届けるときの通知メソッド名） */
export const MOD_LOG_NOTIFICATION = 'qwen/notify/session/mod-log';

/** The error a prompt is refused with while the session's Mods failed to load. （セッションの Mod の読み込みに失敗している間、プロンプトを拒否するときのエラーメッセージ） */
export const ACP_MODS_FAILED =
  'Mods failed to initialize. Fix the Mod configuration and start a new session.';

// 【補足】ログ通知に必要な最小限のインターフェース。実際には ACP の AgentSideConnection（Session.ts の client）が渡される。
export interface ModLogNotifier {
  extNotification(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void>;
}

/**
 * The Mods of one ACP session. The session's Config and its client are its
 * own, so nothing here is shared with another session in the process.
 *
 * 日本語
 * 1 つの ACP セッションの Mod。セッションの Config とクライアントはそのセッション固有なので、
 * ここにあるものはプロセス内の他のセッションと共有されない。
 * 【補足】コンストラクタは private で、生成は static create() 経由（設定で Mod が無効なら undefined を返す
 * ファクトリーメソッド。Java の static factory と同じ発想）。
 */
export class AcpModSession {
  private readonly session: ModSession;
  private readonly translationRows?: AcpDisplayTranslationRows;
  private readonly loading: Promise<void>;
  private failure?: string;

  private constructor(
    config: Config,
    settings: LoadedSettings,
    sessionId: string,
    client: ModLogNotifier,
    sites: readonly ModRenderSite[],
  ) {
    if (displayTranslationTarget(settings) && drawsTranslatedRows(sites)) {
      this.translationRows = new AcpDisplayTranslationRows(config);
    }
    const send = (plugin: string, text: string) =>
      void client
        .extNotification(MOD_LOG_NOTIFICATION, { sessionId, plugin, text })
        .catch((error: unknown) =>
          debugLogger.debug(`Mod log not delivered: ${String(error)}`),
        );
    // A client that draws rows is the desktop the Mods draw on.
    // 行を描画するクライアントは、Mod が描画する先のデスクトップ（surface: 'desktop'）である。
    // 【補足】`ModSession.create(...)!` の `!` は非 null アサーション。create() の後に `!` があるのは、
    // modsWanted() を通過済みなので必ず生成される前提【推測】。
    this.session = ModSession.create(config, settings, {
      surface: sites.length ? 'desktop' : null,
      log: (entry, plugin) => send(plugin, entry.text),
      sites: () => sites,
    })!;
    // Startup does not wait for the Mods; a prompt does. A close stops the
    // load through the Mod session's own lifetime.
    // 起動処理は Mod の読み込みを待たない。待つのはプロンプトの方（admit()）。セッションを閉じると、
    // Mod セッション自身のライフタイムを通じて読み込みも止まる。
    // 【補足】失敗しても loading は reject させず、failure にエラー文字列（最大 2000 文字）を記録する。
    // これにより admit() / askRow() が「失敗した」ことを後から判定できる。
    this.loading = this.session.initialize(new AbortController().signal).then(
      () => this.session.flushLogs(),
      (error: unknown) => {
        this.failure = String(error).slice(0, 2000);
        this.session.flushLogs();
      },
    );
  }

  /**
   * The session's Mods, or none when the settings leave them off. `sites` are
   * the rows the client draws.
   *
   * 日本語
   * セッションの Mod を返す。設定で Mod が無効なら何も返さない（undefined）。`sites` はクライアントが描画する行。
   */
  static create(
    config: Config,
    settings: LoadedSettings,
    sessionId: string,
    client: ModLogNotifier,
    sites: readonly ModRenderSite[] = [],
  ): AcpModSession | undefined {
    return modsWanted(settings)
      ? new AcpModSession(config, settings, sessionId, client, sites)
      : undefined;
  }

  /** Waits for the shared load until this prompt is cancelled. （このプロンプトがキャンセルされるまで、共有の読み込み完了を待つ） */
  // 【補足】読み込みが完了し、かつ失敗していたら内部エラー（ACP_MODS_FAILED + 理由）を投げてプロンプトを拒否する。
  // キャンセルされた場合は何もせず戻る。呼び出し元: Session.ts のプロンプト送信処理。
  async admit(signal: AbortSignal): Promise<void> {
    if ((await settled(this.loading, signal)) && this.failure !== undefined)
      throw RequestError.internalError(
        undefined,
        `${ACP_MODS_FAILED} ${this.failure}`,
      );
  }

  /**
   * Answers a row the client draws, asked with its site and the props it
   * draws with; the envelope is the host's own.
   *
   * 日本語
   * クライアントが描画する行への問い合わせに答える。問い合わせは行の種類（site）と描画に使う props で行われ、
   * 応答の包み（envelope）はホスト側が組み立てる。
   * 【補足】戻り値の status: 'unhooked'（Mod の対象外・Mod 失敗）、'unanswered'（タイムアウト等で答えられない）、
   * それ以外は ModSession.askRow() の結果。表示翻訳が使える行なら、先に translationRows.authorize() で
   * 「このセッション自身の出力か」を確認し、その認可を ModSession に渡す。
   * 呼び出し元: Session.ts の askModRow()。
   */
  async askRow(
    component: unknown,
    props: unknown,
  ): Promise<BridgeModRowAnswer> {
    const row = parseAcpModRow(component, props);
    if (!row) return { status: 'unhooked' };
    const signal = AbortSignal.timeout(ROW_ASK_TIMEOUT_MS);
    if (!(await settled(this.loading, signal))) return { status: 'unanswered' };
    if (this.failure !== undefined) return { status: 'unhooked' };
    const authorization = this.session.canTranslateRow(row.component)
      ? await this.translationRows?.authorize(row.component, row.props.text)
      : undefined;
    return this.session.askRow(row.component, row.props, signal, authorization);
  }

  // 【補足】以下の 6 メソッドは、Session.ts がモデル出力・ツール呼び出し・巻き戻しを観測したときに
  // AcpDisplayTranslationRows へ委譲するための薄いラッパー。表示翻訳が無効（translationRows 未生成）なら
  // `?.`（オプショナルチェーン）により何もしない。
  recordLiveTranslationCheckpoint(promptId: string): void {
    this.translationRows?.recordLiveCheckpoint(promptId);
  }

  rewindLiveTranslationRows(promptId: string): void {
    this.translationRows?.rewindLiveRows(promptId);
  }

  observeModelText(text: string, thought: boolean, attempt: object): void {
    const component = thought ? 'Thinking' : 'AssistantMessage';
    if (this.session.canTranslateRow(component)) {
      this.translationRows?.observe(text, component, attempt);
    }
  }

  settleModelText(attempt: object, completed: boolean): void {
    this.translationRows?.settleAttempt(attempt, completed);
  }

  observeRootToolCall(toolCallId: string, preparing: boolean): void {
    this.translationRows?.observeRootToolCall(toolCallId, preparing);
  }

  rememberCompletedReply(text: string): void {
    if (this.session.canTranslateRow('AssistantMessage'))
      this.translationRows?.rememberCompleted('AssistantMessage', text);
  }

  /**
   * Starts a turn the Mods hear. `abort` stops it for `$.turn.abort` and
   * returns whether it did.
   *
   * 日本語
   * Mod が受け取るターンを開始する。`abort` は Mod から `$.turn.abort` が呼ばれたときにターンを止める関数で、
   * 実際に止めたかどうかを返す。
   * 【補足】ModSession がターンを作らなかった場合（フックが無い等）は undefined を返す。
   */
  startTurn(
    text: string,
    signal: AbortSignal,
    abort: () => boolean,
    promptId: string,
  ): AcpModTurn | undefined {
    const turn = this.session.startTurn(text, signal, abort, promptId);
    return turn ? new AcpModTurn(turn) : undefined;
  }

  // 【補足】ModSession のツール世代を無効化し、実行中の Mod コマンドや保留ログを破棄する。
  // 呼び出し元: Session.ts のスラッシュコマンド処理で `/clear` が新しいセッションを始める直前（startNewSession）。
  invalidateTools(): void {
    this.session.invalidateTools();
  }

  /** Ends the Mods' session after `/clear` gave the Config a new one. （`/clear` で Config に新しいセッションが割り当てられた後、Mod 側のセッションを終える） */
  syncSession(): Promise<void> {
    return this.session.syncSession('clear');
  }

  close(): Promise<void> {
    return this.session.close();
  }
}

/**
 * A turn as the Mods hear it. The shared agent loop hands it its model
 * events; the legacy loop hands it the raw stream, read the same way.
 *
 * 日本語
 * Mod から見た 1 ターン。共有エージェントループ（agent loop）はモデルイベントを渡し（saw）、
 * 旧来のループは生のストリームを渡す（sawStream）。どちらも同じ形に読み替えて Mod に伝える。
 * 【補足】sawStream() は生ストリームのイベントを ServerLlmStreamEvent 相当へ変換する:
 * CHUNK → 思考でないテキスト部分を Content、RETRY → Retry（継続リトライなら isContinuation 付き）、
 * MODEL_FALLBACK（別モデルへの切り替え）→ Retry。`...(cond && {...})` は cond が false なら
 * 何も展開しない（false のスプレッドは無視される）条件付きプロパティの書き方。
 * complete() は中断なら 'aborted'、fail() 済みなら 'error'、それ以外は undefined（イベントから判断）で終了を報告する。
 */
export class AcpModTurn {
  private failed = false;

  constructor(private readonly turn: ModTurn) {}

  saw(event: ServerLlmStreamEvent): void {
    this.turn.saw(event);
  }

  sawStream(event: StreamEvent): void {
    if (event.type === StreamEventType.CHUNK) {
      for (const part of event.value.candidates?.[0]?.content?.parts ?? [])
        if (part.text && !part.thought)
          this.turn.saw({ type: LlmEventType.Content, value: part.text });
    } else if (event.type === StreamEventType.RETRY) {
      this.turn.saw({
        type: LlmEventType.Retry,
        ...(event.isContinuation && { isContinuation: true }),
      });
    } else if (event.type === StreamEventType.MODEL_FALLBACK) {
      // A fallback restarts the response, as a fresh retry does.
      // フォールバックは、新規のリトライと同様に応答を最初からやり直す。
      this.turn.saw({ type: LlmEventType.Retry });
    }
  }

  /** A legacy stream ended: its response is complete. （旧来のストリームが終わった: その応答は完了した） */
  finishStream(usageMetadata?: GenerateContentResponseUsageMetadata): void {
    this.turn.saw({
      type: LlmEventType.Finished,
      value: { reason: undefined, usageMetadata },
    });
  }

  /** A legacy model round failed. （旧来ループのモデル呼び出しラウンドが失敗した） */
  fail(): void {
    this.failed = true;
  }

  complete(aborted: boolean): Promise<void> {
    return this.turn.complete(
      aborted ? 'aborted' : this.failed ? 'error' : undefined,
    );
  }
}
