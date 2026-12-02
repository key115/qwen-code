// 【補足】このファイルの役割: エージェントからの選択式質問（ユーザー入力リクエスト）を Feishu の
// 質問カードとして表示し、回答・取消・期限切れまでの状態遷移を管理するコントローラー。
// - FeishuAdapter.ts の presentUserInputRequest() から present() が呼ばれてカードを送る
// - FeishuAdapter.ts の buildHandlerMap() の 'card.action.trigger'（カードのボタン押下）で claim() が呼ばれる
// - FeishuAdapter.ts の onTaskLifecycle() から、実行（run）終了時に cancelRun() が呼ばれる
// - disconnect 時に dispose() が呼ばれる
// カードの送信・更新・テキスト送信は options（FeishuAdapter が渡すコールバック）に委譲し、このクラスは
// Feishu API を直接知らない（テストしやすくするための依存性注入）。
// 同種の DingTalk 版の実装と挙動を揃えている（FeishuAdapter.ts のコメント「Mirror the DingTalk sibling」参照）。
//
// 【補足】状態遷移（QuestionState）:
//   reserved（登録済み・カード送信中）→ pending（回答待ち）→ claimed（ボタン押下を受理・応答中）→ terminal（終了）
//   どの段階からでも、タイムアウト・run の終了・外部での解決・dispose によって terminal に移る。
import type {
  ChannelUserInputRequestContext,
  UserInputPresentationResult,
} from '@qwen-code/channel-base';
import {
  buildQuestionCard,
  buildQuestionTerminalCard,
  parseQuestionAction,
  parseQuestionAnswers,
  terminalLabels,
} from './question-card.js';

// 【補足】QuestionState は上記の状態遷移。TerminalState は終端カードに表示する最終状態
// （'processing' は claim 応答時の一時表示なのでここには含まれない）。
type QuestionState = 'reserved' | 'pending' | 'claimed' | 'terminal';
type TerminalState = 'submitted' | 'cancelled' | 'expired';

// 【補足】1 つの質問リクエストの状態をまとめたレコード（可変オブジェクトとして各メソッドが更新する）。
// - context: channel-base から渡されたリクエスト情報（質問内容・respond()・onSettled() など）
// - ownerId / chatId / messageId: ボタン押下者・チャット・カードが本物かを照合するための値
// - scopeKey: 「セッション × 質問の持ち主」単位のキー。同じスコープで同時に出せる質問は 1 つだけ
// - timer: 回答期限のタイマー、unsubscribe: onSettled の購読解除関数
// - responding: context.respond() の実行中フラグ（この間に届く onSettled で二重に終了処理しないため）
// - ignoreResponseProjection: dispose 後は応答完了時のカード更新を行わない
// - terminalState / terminalAnswers: 終端カードに表示する状態と回答
// - projection: カード更新処理の Promise チェーン（更新を直列化して順序を守る）
interface QuestionRecord {
  context: ChannelUserInputRequestContext;
  requestId: string;
  runId: string;
  ownerId: string;
  chatId: string;
  scopeKey: string;
  state: QuestionState;
  messageId?: string;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
  responding?: boolean;
  ignoreResponseProjection?: boolean;
  /** The claim callback response already delivered the terminal card, so
   *  projectTerminal must not re-patch it or post a fallback beside it.
   *
   *  日本語
   *  claim のコールバック応答で終端カードを既に届けたので、projectTerminal は
   *  カードを再度パッチしたり、その横に代替テキストを投稿したりしてはならない。 */
  terminalDeliveredByClaim?: boolean;
  terminalState?: TerminalState;
  terminalAnswers?: Record<string, string>;
  projection?: Promise<void>;
}

// 【補足】claim() の戻り値。handled の場合、response は Feishu のカードコールバックへ同期的に返す
// 応答（トースト表示 + カードの即時差し替え）、execute は応答を返した後に非同期で実行する後続処理
// （エージェントへの回答送信）。Feishu はコールバックに短時間で応答する必要があるため、重い処理は
// execute に分離し、FeishuAdapter 側で setImmediate() により応答後に実行される。
export type FeishuQuestionCallbackResult =
  | { kind: 'unhandled' }
  | {
      kind: 'handled';
      response: Record<string, unknown>;
      execute?: () => Promise<void>;
    };

// 【補足】コントローラーが外部（FeishuAdapter）に依存する操作。
// - timeoutMs: 回答期限（FeishuAdapter では 270_000 ms = 4.5 分）
// - sendCard: カードを送信して message_id を返す
// - patchCard: 既存カードを更新し、成功したら true
// - sendFallback: カードを使えないときの通常テキスト送信
// - onError: エラー報告（FeishuAdapter では標準エラーへのログ出力）。`?` は省略可能なメソッド
export interface FeishuQuestionCardControllerOptions {
  timeoutMs: number;
  sendCard(chatId: string, card: Record<string, unknown>): Promise<string>;
  patchCard(messageId: string, card: Record<string, unknown>): Promise<boolean>;
  sendFallback(
    chatId: string,
    text: string,
    sourceLabel?: string,
  ): Promise<void>;
  onError?(operation: string, error: unknown): void;
}

// 【補足】byRequest: requestId → レコード（コールバック照合用）。
// activeByScope: scopeKey → 現在アクティブなレコード（同一スコープでの重複表示を防ぐ）。
// disposed: dispose() 後は新規の質問を受け付けない。
export class FeishuQuestionCardController {
  private readonly byRequest = new Map<string, QuestionRecord>();
  private readonly activeByScope = new Map<string, QuestionRecord>();
  private disposed = false;

  constructor(private readonly options: FeishuQuestionCardControllerOptions) {}

  // 【補足】present: 質問カードを表示する。戻り値の意味（channel-base の UserInputPresentationResult）:
  // - presented: カードを表示した（または既に終了していて表示不要）。回答は後で claim 経由で届く
  // - handled: 表示に失敗したので、こちらで取消応答まで済ませた
  // - unsupported: このチャネルでは扱えない（dispose 済み、または同スコープに未完了の質問がある）。
  //   【推測】呼び出し側は別の手段（テキストでの質問など）にフォールバックする
  // 手順:
  // 1. レコードを reserved で登録し、onSettled を購読（外部で解決/取消されたら終端化する。
  //    claimed かつ respond 中なら自分の応答による settle なので無視）
  // 2. 購読直後に既に terminal なら（同期的に settle 済み）カードを送らずに終わる
  // 3. カードを送信。送信の await 中に状態が変わっていたら（取消された等）、送ったカードを
  //    すぐ終端表示に更新する
  // 4. 送信失敗時: 取消として終端化 → 代替テキストで「カード送信失敗」を通知 → エージェントへ cancelled を応答
  // 5. 成功時: pending にして回答期限タイマーを開始（unref でプロセス終了を妨げない）
  async present(
    context: ChannelUserInputRequestContext,
  ): Promise<UserInputPresentationResult> {
    if (this.disposed) return { kind: 'unsupported' };
    const scopeKey = this.scopeKey(context);
    const active = this.activeByScope.get(scopeKey);
    if (active && active.state !== 'terminal') return { kind: 'unsupported' };

    const record: QuestionRecord = {
      context,
      requestId: context.requestId,
      runId: context.runId,
      ownerId: context.owner.id,
      chatId: context.target.chatId,
      scopeKey,
      state: 'reserved',
    };
    this.byRequest.set(context.requestId, record);
    this.activeByScope.set(scopeKey, record);
    const unsubscribe = context.onSettled((reason) => {
      if (record.state !== 'claimed' || !record.responding) {
        void this.finalize(
          record,
          reason === 'resolved_outside_presenter' ? 'expired' : 'cancelled',
        );
      }
    });
    record.unsubscribe = unsubscribe;
    if (record.state === 'terminal') {
      // The request settled while the adapter awaited pre-presentation work
      // (e.g. endOutputCardBeforeInputRequest). Skip card delivery entirely:
      // sending and then patching terminal would leave a spurious card that
      // looks actionable until the patch lands.
      //
      // 日本語
      // アダプターが表示前の処理（例: endOutputCardBeforeInputRequest）を await している間に
      // リクエストが確定（settle）した。カード送信は丸ごと省略する: 送ってから終端状態にパッチすると、
      // パッチが反映されるまで操作できそうに見える偽のカードが残ってしまうため。
      unsubscribe();
      record.unsubscribe = undefined;
      return { kind: 'presented' };
    }

    try {
      const messageId = await this.options.sendCard(
        record.chatId,
        buildQuestionCard(context),
      );
      if (!messageId)
        throw new Error('Feishu card delivery returned no message id');
      if (
        record.state !== 'reserved' ||
        this.byRequest.get(record.requestId) !== record ||
        this.activeByScope.get(record.scopeKey) !== record
      ) {
        await this.projectTerminal(record, messageId);
        return { kind: 'presented' };
      }
      record.messageId = messageId;
    } catch (error) {
      // Settlement can land during the delivery await; the pre-send terminal
      // branch narrows the static type, so check the runtime state directly.
      //
      // 日本語
      // 送信の await 中に確定（settle）が起こり得る。送信前の terminal 判定の分岐によって静的型が
      // 絞り込まれている（TypeScript は state が 'terminal' ではないと推論してしまう）ので、
      // 実行時の状態は別メソッド経由で直接確認する。
      // 【補足】`record.state === 'terminal'` と直接書くと、型の絞り込み（narrowing）により
      // 「常に false」とみなされコンパイルエラーになるため、isTerminated() を経由している。
      if (this.isTerminated(record)) return { kind: 'presented' };
      this.options.onError?.('question card delivery', error);
      await this.finalize(record, 'cancelled');
      try {
        await this.sendFallback(
          record.chatId,
          this.fallbackText(record.context),
          record.context.sourceLabel,
        );
      } catch (fallbackError) {
        this.options.onError?.('question fallback delivery', fallbackError);
      }
      try {
        await context.respond({ outcome: { outcome: 'cancelled' } });
      } catch (respondError) {
        this.options.onError?.('question delivery cancellation', respondError);
      }
      return { kind: 'handled' };
    }

    record.state = 'pending';
    record.timer = setTimeout(() => {
      void this.expire(record);
    }, this.options.timeoutMs);
    record.timer.unref?.();
    return { kind: 'presented' };
  }

  // 【補足】claim: カードのボタン押下コールバックを処理する（同期関数。Feishu へすぐ応答を返すため）。
  // 1. 質問カード以外のコールバックなら unhandled（FeishuAdapter が停止ボタン等の処理に回す）
  // 2. 該当レコードが無い / pending でない → 「期限切れか処理済み」のトースト
  // 3. 押した人・チャット・カードのいずれかが元の質問と一致しない → 同じく期限切れ扱い
  //    （グループチャットで他人が回答したり、古いカードを押したりするのを防ぐ）
  // 4. submit: 回答を検証し、不正なら警告トーストのみ（pending のまま再回答できる）。
  //    正しければ claimed にして「処理中」カードに差し替え、execute で respond(submitted) を実行
  // 5. cancel: claimed にして「取消済み」カードに差し替え、execute で respond(cancelled) を実行。
  //    このとき終端カードを既に届けているので terminalDeliveredByClaim を立てる
  claim(data: unknown): FeishuQuestionCallbackResult {
    const action = parseQuestionAction(data);
    if (action.kind === 'unhandled') return { kind: 'unhandled' };
    const record = this.byRequest.get(action.requestId);
    if (!record || record.state !== 'pending') return this.expiredResponse();
    if (
      !action.operatorId ||
      !action.chatId ||
      !action.messageId ||
      action.operatorId !== record.ownerId ||
      action.chatId !== record.chatId ||
      action.messageId !== record.messageId
    ) {
      return this.expiredResponse();
    }
    if (action.kind === 'submit') {
      const answers = parseQuestionAnswers(
        record.context.questions,
        action.formValue,
      );
      if (!answers) {
        return {
          kind: 'handled',
          response: {
            toast: { type: 'warning', content: '请完整选择有效答案。' },
          },
        };
      }
      this.markClaimed(record);
      return {
        kind: 'handled',
        response: {
          toast: { type: 'success', content: '答案已提交，正在处理。' },
          card: {
            type: 'raw',
            data: buildQuestionTerminalCard(
              record.context.questions,
              'processing',
              answers,
              record.context.sourceLabel,
            ),
          },
        },
        execute: () => this.respond(record, 'submitted', answers),
      };
    }
    this.markClaimed(record);
    record.terminalDeliveredByClaim = true;
    return {
      kind: 'handled',
      response: {
        toast: { type: 'info', content: '已取消。' },
        card: {
          type: 'raw',
          data: buildQuestionTerminalCard(
            record.context.questions,
            'cancelled',
            undefined,
            record.context.sourceLabel,
          ),
        },
      },
      execute: () => this.respond(record, 'cancelled'),
    };
  }

  // 【補足】cancelRun: 指定 run に属する質問をすべて終端化する（run の終了・取消時）。
  // ユーザーが取消コマンドで止めた場合は 'cancelled'、完了・失敗で終わった場合は 'expired'
  // （FeishuAdapter.ts の onTaskLifecycle() が判定して渡す）。
  // `[...map.values()]` で配列にコピーしてから回すのは、finalize() がループ中に Map から削除するため。
  cancelRun(
    runId: string,
    terminalState: 'cancelled' | 'expired' = 'cancelled',
  ): void {
    for (const record of [...this.byRequest.values()]) {
      if (record.runId === runId) void this.finalize(record, terminalState);
    }
  }

  // 【補足】dispose: チャネル切断時に全質問を期限切れとして終端化し、以後の表示を拒否する。
  dispose(): void {
    this.disposed = true;
    for (const record of [...this.byRequest.values()]) {
      record.ignoreResponseProjection = true;
      void this.finalize(record, 'expired');
    }
  }

  // 【補足】expire: 回答期限タイマーの満了時。pending のままなら期限切れにし、エージェントへ cancelled を応答する。
  private async expire(record: QuestionRecord): Promise<void> {
    if (record.state !== 'pending') return;
    await this.finalize(record, 'expired');
    try {
      await record.context.respond({ outcome: { outcome: 'cancelled' } });
    } catch (error) {
      this.options.onError?.('expired question cancellation', error);
    }
  }

  // 【補足】respond: claim 後の後続処理（execute）。エージェントへ回答（selected + answers）または
  // cancelled を返す。context.respond() は受理されたら true（既に別経路で解決済みなら false）。
  // 受理されなかった・例外が出た場合は 'expired' として終端表示する。
  // responding フラグは、respond() による settle を onSettled リスナーが「外部からの終了」と
  // 誤認しないためのもの（present() 内のリスナー参照）。
  private async respond(
    record: QuestionRecord,
    terminalState: 'submitted' | 'cancelled',
    answers?: Record<string, string>,
  ): Promise<void> {
    if (record.state !== 'claimed') return;
    record.responding = true;
    try {
      const accepted = await record.context.respond(
        terminalState === 'submitted'
          ? {
              outcome: {
                outcome: 'selected',
                optionId: record.context.submitOptionId,
              },
              answers,
            }
          : { outcome: { outcome: 'cancelled' } },
      );
      record.responding = false;
      if (!accepted) {
        this.options.onError?.(
          'question response',
          new Error('Question response was no longer accepted'),
        );
      } else if (terminalState === 'submitted') {
        record.terminalAnswers = answers;
      }
      await this.completeResponse(record, accepted ? terminalState : 'expired');
    } catch (error) {
      record.responding = false;
      this.options.onError?.('question response', error);
      await this.completeResponse(record, 'expired');
    }
  }

  private isTerminated(record: QuestionRecord): boolean {
    return record.state === 'terminal';
  }

  // 【補足】finalize: レコードを終端状態にする共通処理（冪等: 既に terminal なら何もしない）。
  // タイマー解除・購読解除・Map からの削除を行ってから、カードを終端表示に更新する。
  private async finalize(
    record: QuestionRecord,
    terminalState: TerminalState,
  ): Promise<void> {
    if (record.state === 'terminal') return;
    record.state = 'terminal';
    record.terminalState = terminalState;
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    record.unsubscribe?.();
    record.unsubscribe = undefined;
    this.byRequest.delete(record.requestId);
    if (this.activeByScope.get(record.scopeKey) === record) {
      this.activeByScope.delete(record.scopeKey);
    }
    await this.projectTerminal(record);
  }

  // 【補足】completeResponse: respond() 完了後の終端表示。まだ terminal でなければ finalize() に任せる。
  // 既に terminal（応答中に cancelRun 等で終端化済み）の場合は、状態を上書きしてよいときだけ更新する。
  private async completeResponse(
    record: QuestionRecord,
    terminalState: TerminalState,
  ): Promise<void> {
    if (record.state !== 'terminal') {
      await this.finalize(record, terminalState);
      return;
    }
    if (record.ignoreResponseProjection) return;
    // A response settling not-accepted must not flip the terminal state
    // cancelRun already projected (已取消 → 已过期) or re-patch the card.
    // 受理されなかった応答の完了で、cancelRun が既に表示した終端状態を書き換えたり
    // （已取消＝取消済み → 已过期＝期限切れ）、カードを再パッチしたりしてはならない。
    if (terminalState === 'expired' && record.terminalState) return;
    record.terminalState = terminalState;
    await this.projectTerminal(record);
  }

  // 【補足】projectTerminal: 終端状態をカードに反映する（"project" は「表示に投影する」の意）。
  // - messageId が無い（カード未送信）か終端状態が未設定なら何もしない
  // - claim 応答で既に終端カードを届けていれば何もしない
  // - record.projection に .then() で繋ぐことで、複数回呼ばれても更新を直列に実行する
  //   （古い状態のパッチが新しい状態のパッチより後に届くのを防ぐ）
  // - パッチに失敗したら、状態と回答を代替テキストとしてチャットに送る
  // 引数の `messageId = record.messageId` はデフォルト引数（省略時にレコードの値を使う）。
  // present() で送信直後に終端化されたケースでは、まだ record に保存していない messageId を明示的に渡す。
  private projectTerminal(
    record: QuestionRecord,
    messageId = record.messageId,
  ): Promise<void> {
    if (!messageId || !record.terminalState) return Promise.resolve();
    if (record.terminalDeliveredByClaim) return Promise.resolve();
    const terminalState = record.terminalState;
    const answers = record.terminalAnswers;
    const card = buildQuestionTerminalCard(
      record.context.questions,
      terminalState,
      answers,
      record.context.sourceLabel,
    );
    const projection = (record.projection ?? Promise.resolve()).then(
      async () => {
        let patched = false;
        try {
          patched = await this.options.patchCard(messageId, card);
          if (!patched) {
            this.options.onError?.(
              'question card finalization',
              new Error('Feishu card patch was not accepted'),
            );
          }
        } catch (error) {
          this.options.onError?.('question card finalization', error);
        }
        if (!patched) {
          const details = record.context.questions
            .map((question) => {
              const answer = answers?.[question.answerKey];
              return `${question.header}: ${answer ?? question.question}`;
            })
            .join('\n');
          try {
            await this.sendFallback(
              record.chatId,
              `${terminalLabels[terminalState]}\n${details}`,
              record.context.sourceLabel,
            );
          } catch (fallbackError) {
            this.options.onError?.(
              'question terminal fallback delivery',
              fallbackError,
            );
          }
        }
      },
    );
    record.projection = projection;
    return projection;
  }

  // 【補足】「この質問は期限切れか処理済みです」という警告トーストだけを返す応答。
  private expiredResponse(): FeishuQuestionCallbackResult {
    return {
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    };
  }

  // 【補足】ボタン押下を受理した状態にし、回答期限タイマーを止める。
  private markClaimed(record: QuestionRecord): void {
    record.state = 'claimed';
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
  }

  // 【補足】セッション ID と持ち主 ID を NUL 文字（\0）で連結したキー。NUL は ID に現れないので衝突しない。
  private scopeKey(context: ChannelUserInputRequestContext): string {
    return `${context.sessionId}\0${context.owner.id}`;
  }

  // 【補足】カード送信失敗時の代替テキスト（中国語:「質問カードの送信に失敗したためリクエストを取り消しました。
  // 再試行してください」+ 質問と選択肢の一覧）。
  private fallbackText(context: ChannelUserInputRequestContext): string {
    const questions = context.questions
      .map(
        (question) =>
          `- ${question.question}: ${question.options
            .map((option) => option.label)
            .join(', ')}`,
      )
      .join('\n');
    return `互动问题卡片投递失败，该请求已取消，请重试。\n${questions}`;
  }

  // 【補足】sourceLabel の有無で引数の数を変えて options.sendFallback を呼ぶ薄いラッパー。
  private sendFallback(
    chatId: string,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    return sourceLabel
      ? this.options.sendFallback(chatId, text, sourceLabel)
      : this.options.sendFallback(chatId, text);
  }
}
