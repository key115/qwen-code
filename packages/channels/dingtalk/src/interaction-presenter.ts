// 【補足】このファイルの役割: 1 回の実行（run＝ユーザー 1 メッセージに対するエージェントの処理）ごとに、
// DingTalk 上での「見せ方」を調停するプレゼンター。
// - ストリーミング出力をステータスカード（status-card-controller.ts）に逐次反映し、確定時に完了表示へ切り替える。
//   カードで出せなかった場合は sendFallback（通常のテキスト送信）に切り替える。
// - エージェントからの質問（question-card-controller.ts）や権限確認（permission-card-controller.ts）をカードで提示する。
// - 実行の終了（完了・失敗・キャンセル）時にカードを最終状態にする。
// 呼び出し元: DingtalkAdapter.ts（registerRun / startStatusCard / updateStatusCardPhase / appendOutput /
// closeOutput / terminalizeRun / presentInput / presentPermission）。
// 出力をメッセージ単位でどう確定するかの判断は @qwen-code/channel-base の ChannelOutputTurn に委ねている。
import { randomUUID } from 'node:crypto';
import { ChannelOutputTurn, sanitizeSenderName } from '@qwen-code/channel-base';
import type {
  ChannelOutputMode,
  ChannelOutputSegmentContext,
  ChannelOutputSegmentEndReason,
  ChannelPermissionRequestContext,
  ChannelUserInputRequestContext,
  SessionTarget,
  UserInputPresentationResult,
} from '@qwen-code/channel-base';
import { escapeDingTalkMarkdown } from './markdown.js';
import { stripPartialImageMarker } from './outbound-image.js';
import type { QuestionCardController } from './question-card-controller.js';
import type { PermissionCardController } from './permission-card-controller.js';
import type { DingtalkPresentationPhase } from './presentation-phase.js';
import {
  isChinesePresentationLanguage,
  markPartialOutput,
} from './presentation-phase.js';
import {
  CONTENT_LIMIT,
  TRUNCATION_MARKER,
  type StatusCardController,
} from './status-card-controller.js';

// 【補足】実行 1 件分の表示状態。
// - target: カードの送信先（グループなら chatId、個人チャットなら送信者 ID）。
// - baseContext / statusContext: ステータスカードの識別に使うセグメント文脈。statusContext は現在のカード。
// - projectionChain: カード操作を直列化するための Promise の鎖（下の enqueue を参照）。
// - senderPrefix / senderRawPrefix: グループで誰への返信かを示す「@名前」（エスケープ済み／生）。
// - cardDelivered: プレビュー確定でカード上に「配信済み」とした本文。失敗・キャンセルでカードが上書きされたら
//   テキストで再送するために覚えておく。
// - output: 出力をいつ確定送信するかを決める ChannelOutputTurn。terminal は実行が終わったかどうか。
interface RunPresentation {
  runId: string;
  ownerId: string;
  target: { chatId: string; isGroup: boolean };
  baseContext: ChannelOutputSegmentContext;
  statusContext?: ChannelOutputSegmentContext;
  projectionChain: Promise<void>;
  activeSegmentId?: string;
  senderPrefix?: string;
  senderRawPrefix?: string;
  sourceLabel?: string;
  sendFallback?: DingtalkInteractionPresenterOptions['sendFallback'];
  cardDelivered?: { text: string; chatId: string; sessionId: string };
  output: ChannelOutputTurn;
  lastOutputContext?: ChannelOutputSegmentContext;
  terminal: boolean;
}

// 【補足】出力セグメント（モデルの 1 回分の発話）の表示状態。content は全文、preview はカード表示用に
// 上限まで切り詰めたもの、visible は空白以外の文字が届いたか。
interface SegmentPresentation {
  run: RunPresentation;
  context: ChannelOutputSegmentContext;
  content: string;
  preview: string;
  visible: boolean;
}

// 【補足】DingtalkAdapter.ts のコンストラクタから渡される設定と依存。各カードコントローラーは
// interactiveCards 設定で無効化されていれば undefined。prepareOutput は送信前の本文加工
// （画像・ファイルマーカーの処理など）、sendFallback はカードが使えないときのテキスト送信。
export interface DingtalkInteractionPresenterOptions {
  outputMode?: ChannelOutputMode;
  statusCards?: StatusCardController;
  questionCards?: QuestionCardController;
  permissionCards?: PermissionCardController;
  /**
   * Effective Qwen display language. When set to a non-Chinese language the
   * terminal card copy renders in English; unset keeps the historical
   * Simplified Chinese copy.
   *
   * 日本語
   * 実際に有効な Qwen の表示言語。中国語以外が設定されていれば終了時のカード文言は英語で描画される。
   * 未設定なら従来どおり簡体字中国語の文言のまま。
   */
  language?: string;
  prepareOutput?(chatId: string, text: string): Promise<string>;
  sendFallback?(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ): Promise<void>;
}

export interface DingtalkCardSender {
  senderName: string;
}

// 【補足】送信者名の Markdown 記号をエスケープする。markdown.ts の escapeDingTalkMarkdown と違い
// `:` はエスケープしない。
function escapeSenderMarkdownText(text: string): string {
  return text.replace(/([\\`*_[\]{}()#+.!|>~-])/gu, '\\$1');
}

function formatSenderPrefixes(sender: DingtalkCardSender): {
  senderPrefix: string;
  senderRawPrefix: string;
} {
  const senderName = sanitizeSenderName(sender.senderName);
  return {
    senderPrefix: `@${escapeSenderMarkdownText(senderName)}`,
    senderRawPrefix: `@${senderName}`,
  };
}

// 【補足】terminalSegmentIds は既に閉じたセグメント ID の集合。遅れて届いたチャンクが閉じたカードを
// 書き換えないよう弾くために使い、最大 1000 件で古いものから捨てる（addTerminalSegment）。
export class DingtalkInteractionPresenter {
  private readonly runs = new Map<string, RunPresentation>();
  private readonly segments = new Map<string, SegmentPresentation>();
  private readonly terminalSegmentIds = new Set<string>();

  constructor(private readonly options: DingtalkInteractionPresenterOptions) {}

  // 【補足】実行の開始時に呼ばれ、表示状態を登録する。グループで送信者情報があるときだけ「@名前」接頭辞を作る。
  registerRun(
    runId: string,
    ownerId: string,
    target: { chatId: string; isGroup: boolean },
    sessionId = '',
    sender?: DingtalkCardSender,
    sourceLabel?: string,
    sendFallback?: DingtalkInteractionPresenterOptions['sendFallback'],
  ): void {
    this.runs.set(runId, {
      runId,
      ownerId,
      target,
      baseContext: {
        channelName: 'dingtalk',
        sessionId,
        runId,
        segmentId: runId,
        owner: { kind: 'channel_user', id: ownerId },
        target: {
          channelName: 'dingtalk',
          chatId: target.chatId,
          senderId: ownerId,
          isGroup: target.isGroup,
        },
        sourceLabel,
      },
      projectionChain: Promise.resolve(),
      output: new ChannelOutputTurn(this.options.outputMode),
      ...(target.isGroup && sender ? formatSenderPrefixes(sender) : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(sendFallback ? { sendFallback } : {}),
      terminal: false,
    });
  }

  // 【補足】実行開始直後に空のステータスカードを出す（「思考中」などのフェーズ表示用）。
  startStatusCard(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.terminal) return;
    const statusContext = this.ensureStatusContext(run);
    void this.enqueue(run, () => {
      const statusCards = this.options.statusCards;
      const target = this.cardTarget(statusContext.target);
      statusCards?.replace(
        statusContext,
        target,
        this.withSourcePrefix(run, ''),
      );
    });
  }

  updateStatusCardPhase(runId: string, phase: DingtalkPresentationPhase): void {
    const run = this.runs.get(runId);
    if (!run || run.terminal) return;
    void this.enqueue(run, () =>
      this.options.statusCards?.updateRunPhase(runId, phase),
    );
  }

  // 【補足】ストリーミングの 1 チャンクを受け取る。所有者・宛先が実行と一致しない、実行が終了済み、
  // 閉じたセグメント宛てのチャンクは無視する。内容を蓄積し、ChannelOutputTurn がプレビューを許す場合だけ
  // ステータスカードを最新のプレビューで置き換える。
  appendOutput(segment: ChannelOutputSegmentContext, chunk: string): void {
    const run = this.runs.get(segment.runId);
    if (
      !run ||
      run.terminal ||
      run.ownerId !== segment.owner.id ||
      run.target.chatId !== segment.target.chatId ||
      run.target.isGroup !== segment.target.isGroup ||
      !chunk ||
      this.terminalSegmentIds.has(segment.segmentId)
    ) {
      return;
    }
    const existing = this.segments.get(segment.segmentId);
    if (existing && existing.run !== run) return;
    const presentation = existing ?? {
      run,
      context: segment,
      content: '',
      preview: '',
      visible: false,
    };
    presentation.content += chunk;
    presentation.preview = this.boundContent(presentation.preview + chunk);
    presentation.visible ||= chunk.trim().length > 0;
    this.segments.set(segment.segmentId, presentation);
    run.activeSegmentId = segment.segmentId;
    if (!run.output.shouldPreview(presentation.visible ? 'visible' : ''))
      return;
    void this.enqueue(run, () => {
      const statusContext = this.ensureStatusContext(run, segment);
      this.options.statusCards?.replace(
        statusContext,
        this.cardTarget(statusContext.target),
        this.withSourcePrefix(run, presentation.preview),
      );
    });
  }

  // 【補足】セグメントの終了時に呼ばれ、本文をどう確定させるか決める。戻り値は「このプレゼンターが
  // 出力を処理した（呼び出し側で別途送らなくてよい）」かどうか。ChannelOutputTurn.close() の判断ごとに:
  // - skip: 何もしない。
  // - failed: カードを失敗表示にし、カード上で配信済みだった内容をテキストで再送する。
  // - cancelled: 何もしない（終了処理は terminalizeRun 側）。
  // - preview: カードが生きていて保留中の更新を流せたら、カード上で配信済みとして記録する。
  // - complete: prepareOutput で加工し（部分出力なら「(partial)」を付け）、カードを完了表示にする。
  //   カードで完了できなければ sendFallback でテキスト送信し、カードは破棄扱い（abandon）にする。
  //   rotate が true なら以降の出力は新しいカードにする（statusContext をリセット）。
  closeOutput(
    segmentId: string,
    text: string,
    reason: ChannelOutputSegmentEndReason,
    segment?: ChannelOutputSegmentContext,
  ): Promise<boolean> {
    let presentation = this.segments.get(segmentId);
    if (!presentation && segment && text) {
      this.appendOutput(segment, text);
      presentation = this.segments.get(segmentId);
    }
    if (!presentation) return Promise.resolve(false);
    const run = presentation.run;
    if (run.terminal) return Promise.resolve(false);
    this.segments.delete(segmentId);
    this.addTerminalSegment(segmentId);
    if (run.activeSegmentId === segmentId) {
      run.activeSegmentId = undefined;
    }
    return this.enqueue(run, async () => {
      const decision = run.output.close(text || presentation.content, reason);
      if (decision.kind === 'skip') return true;
      const statusCards = this.options.statusCards;
      const statusContext = this.ensureStatusContext(run, presentation.context);
      if (decision.kind === 'failed') {
        statusCards?.ensure(
          statusContext,
          this.cardTarget(statusContext.target),
        );
        statusCards?.fail(
          statusContext.segmentId,
          this.withSenderPrefix(run, '本次处理失败，请稍后重试。'),
        );
        await this.redeliverCardDeliveredContent(run);
        return statusCards !== undefined;
      }
      if (decision.kind === 'cancelled') {
        return statusCards !== undefined;
      }
      if (decision.kind === 'preview') {
        const deliveredViaCard =
          statusCards !== undefined &&
          (await statusCards.isCardLive(statusContext.segmentId)) &&
          (await statusCards.flushPending(statusContext.segmentId));
        if (deliveredViaCard) {
          run.cardDelivered = {
            text: stripPartialImageMarker(decision.text),
            chatId: presentation.context.target.chatId,
            sessionId: presentation.context.sessionId,
          };
        }
        run.lastOutputContext = presentation.context;
        return true;
      }
      if (!decision.rotate) {
        statusCards?.ensure(
          statusContext,
          this.cardTarget(statusContext.target),
        );
      }
      let output = this.options.prepareOutput
        ? await this.options.prepareOutput(
            presentation.context.target.chatId,
            decision.text,
          )
        : decision.text;
      const partial = segment?.partial ?? presentation.context.partial;
      if (partial) output = markPartialOutput(output, this.options.language);
      const completed =
        statusCards !== undefined &&
        (await statusCards.complete(
          statusContext.segmentId,
          this.withSenderPrefix(run, output),
          undefined,
          partial,
        ));
      if (decision.rotate) run.statusContext = undefined;
      if (completed) return true;
      const fallbackText = stripPartialImageMarker(output);
      if (!fallbackText || !(run.sendFallback ?? this.options.sendFallback))
        return false;
      await this.sendFallback(
        run,
        presentation.context.target.chatId,
        fallbackText,
        presentation.context.sessionId,
      );
      statusCards?.abandon(statusContext.segmentId);
      return true;
    });
  }

  // 【補足】エージェントからの質問（ユーザー入力要求）を質問カードで提示する。実行の所有者・宛先と
  // 一致しない、またはカードが無効なら unsupported を返し、呼び出し側（channel-base）は別の提示方法に切り替える。
  presentInput(
    context: ChannelUserInputRequestContext,
  ): Promise<UserInputPresentationResult> {
    const run = this.runs.get(context.runId);
    if (
      !run ||
      run.terminal ||
      run.ownerId !== context.owner.id ||
      run.target.chatId !== context.target.chatId ||
      run.target.isGroup !== context.target.isGroup
    ) {
      return Promise.resolve({ kind: 'unsupported' });
    }
    const questionCards = this.options.questionCards;
    if (!questionCards) return Promise.resolve({ kind: 'unsupported' });
    return questionCards.present(context, this.cardTarget(context.target));
  }

  // 【補足】ツール実行の権限確認を権限カードで提示する。条件は presentInput と同じ。
  presentPermission(
    context: ChannelPermissionRequestContext,
  ): Promise<UserInputPresentationResult> {
    const run = this.runs.get(context.runId);
    if (
      !run ||
      run.terminal ||
      run.ownerId !== context.owner.id ||
      run.target.chatId !== context.target.chatId ||
      run.target.isGroup !== context.target.isGroup
    ) {
      return Promise.resolve({ kind: 'unsupported' });
    }
    const permissionCards = this.options.permissionCards;
    if (!permissionCards) return Promise.resolve({ kind: 'unsupported' });
    return permissionCards.present(context, this.cardTarget(context.target));
  }

  // 【補足】終了時のカード文言。language が明示的に中国語以外なら英語、それ以外（未設定を含む）は簡体字中国語。
  private terminalCopy(): {
    failed: string;
    stopped: string;
    cancelled: string;
  } {
    if (
      this.options.language !== undefined &&
      !isChinesePresentationLanguage(this.options.language)
    ) {
      return {
        failed: 'Processing failed, please try again later.',
        stopped: 'Task stopped',
        cancelled: 'Task cancelled',
      };
    }
    return {
      failed: '本次处理失败，请稍后重试。',
      stopped: '任务已停止',
      cancelled: '任务已取消',
    };
  }

  // 【補足】実行の終了処理。未回答の質問・権限カードを無効化し、状態を terminal にしてから、
  // キュー上でステータスカードを最終状態にする:
  // - failed: 失敗表示 + カード上の配信済み内容をテキストで再送。
  // - cancelled: 停止／キャンセル表示 + ステータスカードのキャンセル処理 + 配信済み内容の再送。
  // - completed: 残っている最終出力でカードを完了させる（できなければテキスト送信）。
  // 最後に、自分が登録したものと同じなら runs から削除する（その間に同じ runId が再登録されていたら消さない）。
  terminalizeRun(
    runId: string,
    terminal: 'completed' | 'failed' | 'cancelled',
    detail = '',
  ): void {
    const run = this.runs.get(runId);
    if (!run || run.terminal) return;
    this.options.questionCards?.cancelRun(
      runId,
      terminal === 'cancelled' &&
        (detail === 'cancel_command' || detail === 'clear')
        ? 'cancelled'
        : 'expired',
    );
    this.options.permissionCards?.cancelRun(runId);
    run.terminal = true;
    const activeSegmentId = run.activeSegmentId;
    run.activeSegmentId = undefined;
    if (activeSegmentId) {
      this.segments.delete(activeSegmentId);
      this.addTerminalSegment(activeSegmentId);
    }
    const copy = this.terminalCopy();
    const finalization = this.enqueue(run, async () => {
      const finalOutput = run.output.finish(terminal);
      if (terminal === 'failed') {
        const statusContext = this.ensureStatusContext(run);
        this.options.statusCards?.ensure(
          statusContext,
          this.cardTarget(statusContext.target),
        );
        this.options.statusCards?.fail(
          statusContext.segmentId,
          this.withSenderPrefix(run, copy.failed),
        );
        await this.redeliverCardDeliveredContent(run);
      } else if (terminal === 'cancelled') {
        const statusContext = run.statusContext;
        if (statusContext) {
          this.options.statusCards?.replace(
            statusContext,
            this.cardTarget(statusContext.target),
            this.withSenderPrefix(
              run,
              detail === 'cancel_command' ? copy.stopped : copy.cancelled,
            ),
          );
        }
        this.options.statusCards?.cancelRun(
          runId,
          detail === 'cancel_command' ? 'cancel_command' : 'dropped',
        );
        await this.redeliverCardDeliveredContent(run);
      } else {
        // Completing without a final segment (e.g. an empty response after the
        // last boundary) leaves the eagerly created card running forever.
        // 最終セグメント無しで完了すると（例: 最後の区切りの後の応答が空）、先回りで作成したカードが
        // いつまでも「実行中」のまま残ってしまう。
        const statusContext = run.statusContext;
        if (statusContext) {
          const context = run.lastOutputContext ?? run.baseContext;
          const output =
            finalOutput && this.options.prepareOutput
              ? await this.options.prepareOutput(
                  context.target.chatId,
                  finalOutput,
                )
              : finalOutput;
          const completed = await this.options.statusCards?.complete(
            statusContext.segmentId,
            output ? this.withSenderPrefix(run, output) : '',
            (retained) =>
              retained
                ? this.withSenderPrefix(
                    run,
                    this.withoutRenderedSourcePrefix(run, retained),
                  )
                : retained,
          );
          if (!completed && output) {
            await this.sendFallback(
              run,
              context.target.chatId,
              stripPartialImageMarker(output),
              context.sessionId,
            );
          }
        }
      }
    });
    void finalization.then(
      () => {
        if (this.runs.get(runId) === run) this.runs.delete(runId);
      },
      () => {
        if (this.runs.get(runId) === run) this.runs.delete(runId);
      },
    );
  }

  // 【補足】キュー上の「予約枠」を確保する。質問・権限カードのコントローラーが、カードの最終表示更新を
  // ステータスカードの更新と正しい順序で行うために使う（PermissionCardController の reserveRunProjection）。
  // 仕組み:
  // 1. まだ中身の決まっていない Promise（operation）を作り、それを待つ処理を今すぐキューに積む。
  // 2. 返した関数に実際の処理（execute）が渡されたときに operation を解決し、キュー上の順番でそれを実行する。
  // こうすると「予約した時点の順番」で処理が走り、後から積まれたステータスカード更新に追い越されない。
  // `let supplyOperation!:` の `!` は「代入前に使わない」とコンパイラに約束する明確な代入表明（definite assignment）。
  reserveProjection(
    runId: string,
  ): ((operation: () => Promise<void>) => Promise<void>) | undefined {
    const run = this.runs.get(runId);
    if (!run || run.terminal) return undefined;
    let supplyOperation!: (operation: () => Promise<void>) => void;
    const operation = new Promise<() => Promise<void>>((resolve) => {
      supplyOperation = resolve;
    });
    const result = this.enqueue(run, async () => {
      const execute = await operation;
      await execute();
    });
    let supplied = false;
    return (execute) => {
      if (!supplied) {
        supplied = true;
        supplyOperation(execute);
      }
      return result;
    };
  }

  /**
   * A failed or cancelled terminal overwrites the single continuity card,
   * erasing content a boundary already declared delivered there. Send it as
   * a text message so it survives the overwrite.
   *
   * 日本語
   * 失敗またはキャンセルによる終了は、1 枚しかない継続カードを上書きし、区切りの時点でそこに配信済みと
   * された内容を消してしまう。上書き後も残るよう、その内容をテキストメッセージとして送る。
   */
  private async redeliverCardDeliveredContent(
    run: RunPresentation,
  ): Promise<void> {
    const delivered = run.cardDelivered;
    if (!delivered || !(run.sendFallback ?? this.options.sendFallback)) return;
    run.cardDelivered = undefined;
    await this.sendFallback(
      run,
      delivered.chatId,
      delivered.text,
      delivered.sessionId,
    );
  }

  // 【補足】実行ごとのカード操作を直列化する。前の操作の Promise に then でつなぎ、成功・失敗どちらでも
  // 鎖を継続させる（失敗で以降の操作が止まらないよう、鎖側は undefined に変換している）。
  // 戻り値は操作自体の結果（失敗ならその reject）を呼び出し側に返す。
  private enqueue<T>(
    run: RunPresentation,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const result = run.projectionChain.then(operation);
    run.projectionChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // 【補足】カード本文の上限を超えたら、先頭を切り捨て「末尾」を残す（ストリーミングでは最新部分が重要なため）。
  // 切り詰めた印として TRUNCATION_MARKER を先頭に付ける。
  private boundContent(content: string, limit = CONTENT_LIMIT): string {
    if (content.length <= limit) return content;
    if (limit === 0) return '';
    if (limit <= TRUNCATION_MARKER.length) return content.slice(-limit);
    return `${TRUNCATION_MARKER}${content.slice(
      content.length - (limit - TRUNCATION_MARKER.length),
    )}`;
  }

  // 【補足】確定表示用に「@送信者」と出所ラベル（sourceLabel）を本文の前に付ける。既に付いている接頭辞は
  // 二重にならないよう取り除き、接頭辞の分だけ本文の上限を減らす。
  private withSenderPrefix(run: RunPresentation, content: string): string {
    const prefixes = [
      run.senderPrefix,
      run.sourceLabel ? escapeDingTalkMarkdown(run.sourceLabel) : undefined,
    ].filter((value): value is string => Boolean(value));
    if (prefixes.length === 0) return this.boundContent(content);
    const body = this.withoutExistingSenderPrefix(run, content);
    const prefix = prefixes.join('\n\n');
    if (!body) return prefix;
    const separator = '\n\n';
    const bodyLimit = Math.max(
      0,
      CONTENT_LIMIT - prefix.length - separator.length,
    );
    return `${prefix}${separator}${this.boundContent(body, bodyLimit)}`;
  }

  // 【補足】プレビュー用に出所ラベルだけを本文の前に付ける（「@送信者」は付けない）。
  private withSourcePrefix(run: RunPresentation, content: string): string {
    if (!run.sourceLabel) return this.boundContent(content);
    const sourceLabel = escapeDingTalkMarkdown(run.sourceLabel);
    if (!content) return sourceLabel;
    return `${sourceLabel}\n\n${this.boundContent(
      content,
      Math.max(0, CONTENT_LIMIT - sourceLabel.length - 2),
    )}`;
  }

  // 【補足】テキスト送信。実行ごとに登録された sendFallback を優先し、無ければ全体の設定を使う。
  private async sendFallback(
    run: RunPresentation,
    chatId: string,
    text: string,
    sessionId: string,
  ): Promise<void> {
    const sendFallback = run.sendFallback ?? this.options.sendFallback;
    if (!sendFallback) return;
    if (run.sourceLabel) {
      await sendFallback(chatId, text, sessionId, run.sourceLabel);
      return;
    }
    await sendFallback(chatId, text, sessionId);
  }

  // 【補足】本文先頭の「@送信者」（エスケープ済み・生のどちらも）を、後ろに空白が続く場合に限り繰り返し取り除く。
  private withoutExistingSenderPrefix(
    run: RunPresentation,
    content: string,
  ): string {
    const prefixes = new Set([run.senderPrefix, run.senderRawPrefix]);
    let body = content;
    while (body) {
      let removed = false;
      for (const prefix of prefixes) {
        if (!prefix) continue;
        if (body === prefix) return '';
        if (!body.startsWith(prefix)) continue;
        const remainder = body.slice(prefix.length);
        if (/^\s/u.test(remainder)) {
          body = remainder.replace(/^\s{1,2}/u, '');
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
    return body;
  }

  // 【補足】カードに残っていた本文から、描画済みの出所ラベル接頭辞を取り除く（付け直す前の正規化）。
  private withoutRenderedSourcePrefix(
    run: RunPresentation,
    content: string,
  ): string {
    if (!run.sourceLabel) return content;
    const rendered = escapeDingTalkMarkdown(run.sourceLabel);
    if (content === rendered) return '';
    const prefix = `${rendered}\n\n`;
    return content.startsWith(prefix) ? content.slice(prefix.length) : content;
  }

  // 【補足】現在のステータスカード用文脈を返す。無ければセグメントの文脈をコピーするか、
  // 「runId:ランダム ID」で新しいカード用の文脈を作る。
  private ensureStatusContext(
    run: RunPresentation,
    segment?: ChannelOutputSegmentContext,
  ): ChannelOutputSegmentContext {
    if (run.statusContext) return run.statusContext;
    run.statusContext = segment
      ? { ...segment }
      : { ...run.baseContext, segmentId: `${run.runId}:${randomUUID()}` };
    return run.statusContext;
  }

  // 【補足】カードの送信先を決める。グループならグループの chatId、個人チャットなら相手ユーザー（senderId）。
  // 個人チャットのカード配信（IM_ROBOT）はユーザー ID を宛先にするため。
  private cardTarget(target: SessionTarget): {
    chatId: string;
    isGroup: boolean;
  } {
    const isGroup = target.isGroup === true;
    return {
      chatId: isGroup ? target.chatId : target.senderId,
      isGroup,
    };
  }

  // 【補足】Set は挿入順を保つので、values().next() で最も古い要素を取り出して上限 1000 件を維持できる。
  private addTerminalSegment(segmentId: string): void {
    this.terminalSegmentIds.add(segmentId);
    while (this.terminalSegmentIds.size > 1000) {
      const oldest = this.terminalSegmentIds.values().next().value;
      if (oldest === undefined) break;
      this.terminalSegmentIds.delete(oldest);
    }
  }
}
