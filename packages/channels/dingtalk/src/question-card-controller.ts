// 【補足】このファイルの役割: エージェントからユーザーへの質問（ask_user_question 系のユーザー入力要求）を
// DingTalk のインタラクティブカード（フォーム付き質問カード）として表示し、回答を受け取って
// ChannelBase 側へ返す QuestionCardController を定義する。
// - 生成: packages/channels/dingtalk/src/DingtalkAdapter.ts（questionCard.enabled のとき new する）
// - 提示: interaction-presenter.ts の presentInput() → present()
// - 回答受付: DingtalkAdapter.ts のカードコールバック処理 → claim()
// - 実行終了時の後始末: interaction-presenter.ts の terminalizeRun() → cancelRun()
// 状態遷移は reserved（カード作成中）→ pending（回答待ち）→ claimed（回答受付済み・応答処理中）
// → terminal（確定済み）の一方向。terminal になったカードは「送信済み」「期限切れ」等の表示に更新する。
import { randomUUID } from 'node:crypto';
import type {
  ChannelUserInputRequestContext,
  UserInputPresentationResult,
} from '@qwen-code/channel-base';
import {
  QUESTION_CARD_TEMPLATE_ID,
  type DingtalkInteractiveCardClient,
} from './interactive-card-client.js';
import type {
  DingtalkCardCallback,
  DingtalkCardCallbackResult,
} from './interactive-card-types.js';
import { escapeDingTalkMarkdown } from './markdown.js';

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// - reserved: カードの作成・配信中（まだユーザーは回答できない）
// - pending: 配信済みで回答待ち（タイムアウトタイマーが動いている）
// - claimed: 回答/キャンセル操作を受け付け、respond() の完了を待っている
// - terminal: 確定済み。各 Map から削除され、以降の操作は無視される
type QuestionState = 'reserved' | 'pending' | 'claimed' | 'terminal';
// 【補足】確定時の理由。projectTerminal() でカードの表示文言（Submitted / Expired 等）に変換される。
// resolved_outside_presenter は、カード以外の経路（例: チャットへのテキスト返信）で回答済みになった場合。
type QuestionTerminalState =
  | 'submitted'
  | 'cancelled'
  | 'expired'
  | 'resolved_outside_presenter';

// 【補足】選択肢「Other（その他）」を表す内部値。実際の選択肢ラベルと衝突しにくい値にしてある。
// これが選ばれた場合は `<answerKey>_other` のテキスト欄に入力された値を回答として使う。
const OTHER_OPTION_VALUE = '__qwen_other__';

// 【補足】1 件の質問（= 1 枚のカード）に関する状態をまとめたレコード。
// - outTrackId: DingTalk 側でカードを識別する追跡 ID（コールバックの照合に使う）
// - scopeKey: 「セッション + 質問の所有者」単位のキー。同じスコープでは最新の 1 枚だけを有効にする
// - sequence: 作成順の連番。カード作成中に新しい質問が来たかどうかの判定に使う
// - delivered: カード配信に成功したか（未配信なら確定表示への更新は行わない）
// - forbiddenActors: 所有者以外で操作してきたユーザー。注意メッセージを 1 回だけ出すために記録する
// - finishTerminalProjection: interaction-presenter の出力キューに予約した「確定表示の更新」枠
// - timer / unsubscribe: タイムアウト用タイマーと onSettled 購読の解除関数
interface QuestionRecord {
  context: ChannelUserInputRequestContext;
  target: { chatId: string; isGroup: boolean };
  outTrackId: string;
  scopeKey: string;
  sequence: number;
  state: QuestionState;
  delivered: boolean;
  forbiddenActors: Set<string>;
  terminalState?: QuestionTerminalState;
  terminalDescription?: string;
  finishTerminalProjection?: (operation: () => Promise<void>) => Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
}

// 【補足】コントローラーの依存（DingtalkAdapter.ts から注入される）。
// - client: カードの作成・更新 API クライアント
// - timeoutMs: 回答待ちのタイムアウト（ミリ秒）
// - sendFallback: カード作成に失敗したときに通常のテキストメッセージを送る関数
// - reserveRunProjection: 実行（run）単位の出力順序を保つため、確定表示の更新をキューに予約する関数
//   （interaction-presenter.ts の reserveProjection()）。メソッド名の後ろの `?` は省略可能を意味する
// - onError: 失敗をログに出すためのコールバック（例外は外へ投げない設計）
export interface QuestionCardControllerOptions {
  client: DingtalkInteractiveCardClient;
  timeoutMs: number;
  sendFallback(
    chatId: string,
    text: string,
    sourceLabel?: string,
  ): Promise<void>;
  reserveRunProjection?(
    runId: string,
  ): ((operation: () => Promise<void>) => Promise<void>) | undefined;
  onError?(operation: string, error: unknown): void;
}

// 【補足】同じ QuestionRecord を複数の索引（Map）で引けるようにしている。
// - byRequest: requestId → レコード（cancelRun で使う）
// - byOutTrack: カード追跡 ID → レコード（カードのコールバック照合で使う）
// - activeByScope: スコープ（セッション+所有者）→ 現在有効なレコード
// - pendingByRun: runId → 回答待ちの requestId 集合（実行終了時に一括キャンセルするため）
// `constructor(private readonly options: ...)` はパラメータプロパティで、
// Java でいう「フィールド宣言 + コンストラクタでの代入」を 1 行で書く TypeScript の構文。
export class QuestionCardController {
  private readonly byRequest = new Map<string, QuestionRecord>();
  private readonly byOutTrack = new Map<string, QuestionRecord>();
  private readonly activeByScope = new Map<string, QuestionRecord>();
  private readonly pendingByRun = new Map<string, Set<string>>();
  private nextSequence = 0;

  constructor(private readonly options: QuestionCardControllerOptions) {}

  // 【補足】質問カードを作成・配信する。戻り値の kind の意味:
  // - presented: カードで提示した（回答は後で claim() 経由で届く）
  // - handled: カード作成に失敗し、テキストで通知したうえで要求をキャンセル済み
  // - unsupported: カードでは扱えない（ChannelBase 既定のテキスト提示に任せる）
  // 処理の流れ:
  // 1. 同じスコープに未確定のカードがあれば、同じ run なら unsupported を返し（同一実行内の
  //    複数質問はカードで並行表示しない）、別 run なら古いカードを「期限切れ」にして置き換える。
  // 2. レコードを reserved で登録し、onSettled で「別経路での解決/キャンセル」を購読する。
  // 3. カードを作成・配信する（await 中に状態が変わりうる点に注意）。
  // 4. 配信後、既に terminal なら確定表示へ更新、より新しい質問が来ていれば自分を期限切れにする。
  // 5. それ以外は pending にしてタイムアウトタイマーを開始する。
  async present(
    context: ChannelUserInputRequestContext,
    target: { chatId: string; isGroup: boolean },
  ): Promise<UserInputPresentationResult> {
    const scopeKey = this.scopeKey(context);
    const active = this.activeByScope.get(scopeKey);
    // 【補足】`active?.state` はオプショナルチェーン。active が undefined なら例外ではなく undefined になる。
    // `void this.finalize(...)` は Promise を待たずに投げっぱなしにする明示（未処理 Promise の lint 回避）。
    if (active?.state === 'reserved' || active?.state === 'pending') {
      if (active.context.runId === context.runId) {
        return { kind: 'unsupported' };
      }
      if (active.state === 'pending') this.reserveTerminalProjection(active);
      void this.finalize(
        active,
        'expired',
        'A newer question is available. Answer the latest card.',
      );
    }
    const record: QuestionRecord = {
      context,
      target,
      outTrackId: `qwen-question-${randomUUID()}`,
      scopeKey,
      sequence: this.nextSequence++,
      state: 'reserved',
      delivered: false,
      forbiddenActors: new Set(),
    };
    this.byRequest.set(context.requestId, record);
    this.byOutTrack.set(record.outTrackId, record);
    this.activeByScope.set(record.scopeKey, record);
    // 【補足】ChannelBase.ts の onSettled() は、既に解決済みならリスナーを「同期的に」即呼び出す。
    // その場合ここで record が terminal になるため、直後の `if (record.state === 'terminal')` で
    // 購読をすぐ解除している。claimed（回答処理中）の場合は respond() 側が確定させるので何もしない。
    const unsubscribe = context.onSettled((reason) => {
      if (record.state === 'claimed') return;
      if (record.state === 'pending') this.reserveTerminalProjection(record);
      void this.finalize(
        record,
        reason === 'resolved_outside_presenter'
          ? 'resolved_outside_presenter'
          : 'cancelled',
      );
    });
    record.unsubscribe = unsubscribe;
    if (record.state === 'terminal') unsubscribe();

    try {
      await this.options.client.createAndDeliver({
        templateId: QUESTION_CARD_TEMPLATE_ID,
        outTrackId: record.outTrackId,
        target,
        cardParamMap: this.cardData(context),
      });
      record.delivered = true;
    } catch (error) {
      // 【補足】カード作成失敗時のフォールバック: 作成中に既に確定していれば何もせず、そうでなければ
      // 自身をキャンセル扱いで確定 → 質問内容をテキストで送信 → エージェントには「キャンセル」と応答する。
      // テキスト送信の失敗はログのみで握りつぶし、エージェントへの応答は必ず行う（待ち続けを防ぐ）。
      // `...(cond ? [x] : [])` は条件付きで引数を追加するスプレッド構文。
      this.options.onError?.('question card creation', error);
      if (record.state === 'terminal') {
        return { kind: 'presented' };
      }
      await this.finalize(record, 'cancelled');
      try {
        await this.options.sendFallback(
          context.target.chatId,
          this.fallbackText(context),
          ...(context.sourceLabel ? [context.sourceLabel] : []),
        );
      } catch (fallbackError) {
        this.options.onError?.('question fallback delivery', fallbackError);
      }
      await context.respond({ outcome: { outcome: 'cancelled' } });
      return { kind: 'handled' };
    }

    // 【補足】await 中に onSettled 等で確定済みになっていた場合: finalize() 時点ではまだ delivered=false で
    // 表示更新されていないため、ここで改めて確定表示に更新する。
    if (record.state !== 'reserved') {
      await this.projectTerminal(record);
      return { kind: 'presented' };
    }
    // 【補足】カード作成中に同じスコープへより新しい質問が来た場合、古い自分は期限切れにする。
    const latest = this.activeByScope.get(record.scopeKey);
    if (latest && latest.sequence > record.sequence) {
      await this.finalize(
        record,
        'expired',
        'A newer question is available. Answer the latest card.',
      );
      return { kind: 'presented' };
    }
    record.state = 'pending';
    this.activeByScope.set(record.scopeKey, record);
    const pending = this.pendingByRun.get(context.runId) ?? new Set<string>();
    pending.add(context.requestId);
    this.pendingByRun.set(context.runId, pending);
    // 【補足】unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    record.timer = setTimeout(() => {
      void this.expire(record);
    }, this.options.timeoutMs);
    record.timer.unref?.();
    return { kind: 'presented' };
  }

  // 【補足】カードのコールバック（送信/キャンセルボタン押下）を受け付けるかを同期的に判定する。
  // DingtalkAdapter.ts のカードコールバック処理から、権限カードで扱われなかった場合に呼ばれる。
  // 判定順:
  // 1. 対象カードが無い/回答待ちでない → ignored
  // 2. 操作者が質問の所有者でない → 初回のみ forbidden（注意メッセージ送信用）、2 回目以降は ignored
  // 3. フォーム情報を含まないコールバック → ignored
  // 4. キャンセル操作 → accepted（execute でエージェントへキャンセルを応答）
  // 5. 送信操作でフォームが妥当 → accepted（execute で回答を応答）
  // 状態を先に claimed にしておくことで、ACK 後に execute() が走るまでの間の二重処理を防ぐ。
  claim(callback: DingtalkCardCallback): DingtalkCardCallbackResult {
    const record = this.byOutTrack.get(callback.outTrackId);
    if (!record || record.state !== 'pending') {
      return { kind: 'ignored', actorId: callback.actorId };
    }
    if (record.context.owner.id !== callback.actorId) {
      if (record.forbiddenActors.has(callback.actorId)) {
        return { kind: 'ignored' };
      }
      record.forbiddenActors.add(callback.actorId);
      return {
        kind: 'forbidden',
        actorId: callback.actorId,
        target: record.target,
      };
    }
    if (callback.hasBusinessPayload === false) {
      return { kind: 'ignored', actorId: callback.actorId };
    }
    if (callback.isCancel || callback.actionId === 'cancel') {
      this.reserveTerminalProjection(record);
      record.state = 'claimed';
      return {
        kind: 'accepted',
        execute: () => this.respond(record, 'cancelled'),
      };
    }
    if (
      callback.actionId !== 'submit' &&
      callback.actionId !== record.context.requestId
    ) {
      return { kind: 'ignored', actorId: callback.actorId };
    }
    const answers = this.parseAnswers(record, callback.formData);
    if (!answers) return { kind: 'ignored', actorId: callback.actorId };
    this.reserveTerminalProjection(record);
    record.state = 'claimed';
    return {
      kind: 'accepted',
      execute: () => this.respond(record, 'submitted', answers),
    };
  }

  // 【補足】実行（run）の終了時に、その実行に属する回答待ちの質問カードをまとめて確定させる。
  // interaction-presenter.ts の terminalizeRun() から呼ばれ、ユーザーの明示的な取り消し
  // （cancel コマンドや clear）なら 'cancelled'、それ以外の終了なら 'expired' が渡される。
  // ループ中に finalize() が pendingByRun を変更するため、先に配列へコピー（`[...set]`）している。
  cancelRun(
    runId: string,
    terminalState: 'cancelled' | 'expired' = 'cancelled',
  ): void {
    const requestIds = [...(this.pendingByRun.get(runId) ?? [])];
    for (const requestId of requestIds) {
      const record = this.byRequest.get(requestId);
      if (record) {
        this.reserveTerminalProjection(record);
        void this.finalize(
          record,
          terminalState,
          terminalState === 'expired'
            ? 'This question is no longer available.'
            : undefined,
        );
      }
    }
  }

  // 【補足】claim() が返した execute() の実体。ChannelBase へ回答（submitOptionId を選んだ扱い + answers）
  // またはキャンセルを返す。respond() が false（既に別経路で解決済み等）や例外の場合は「期限切れ」で確定する。
  private async respond(
    record: QuestionRecord,
    terminalState: 'submitted' | 'cancelled',
    answers?: Record<string, string>,
  ): Promise<void> {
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
      await this.finalize(
        record,
        accepted ? terminalState : 'expired',
        accepted ? undefined : 'This question is no longer available.',
      );
    } catch (error) {
      this.options.onError?.('question response', error);
      await this.finalize(
        record,
        'expired',
        'This question is no longer available.',
      );
    }
  }

  // 【補足】タイムアウト時の処理。カードを期限切れ表示にしたうえで、エージェントにはキャンセルを返す
  // （応答しないとエージェント側が質問の回答を待ち続けてしまうため）。
  private async expire(record: QuestionRecord): Promise<void> {
    if (record.state !== 'pending') return;
    this.reserveTerminalProjection(record);
    await this.finalize(record, 'expired');
    try {
      await record.context.respond({ outcome: { outcome: 'cancelled' } });
    } catch (error) {
      this.options.onError?.('expired question cancellation', error);
    }
  }

  // 【補足】レコードを terminal に確定させる唯一の入口（冪等: 2 回目以降は何もしない）。
  // 1. 状態・理由・説明文を記録し、タイマーと onSettled 購読を解除
  // 2. 各索引 Map から取り除く（activeByScope は自分が最新のときだけ削除）
  // 3. 配信済みならカードを確定表示に更新する。出力キューの枠を予約済みならその枠内で実行し、
  //    同じ run の他の出力（ステータスカード等）との表示順を保つ。
  private async finalize(
    record: QuestionRecord,
    state: QuestionTerminalState,
    description?: string,
  ): Promise<void> {
    if (record.state === 'terminal') return;
    record.state = 'terminal';
    record.terminalState = state;
    record.terminalDescription = description;
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    record.unsubscribe?.();
    record.unsubscribe = undefined;
    this.byRequest.delete(record.context.requestId);
    this.byOutTrack.delete(record.outTrackId);
    if (this.activeByScope.get(record.scopeKey) === record) {
      this.activeByScope.delete(record.scopeKey);
    }
    const pending = this.pendingByRun.get(record.context.runId);
    pending?.delete(record.context.requestId);
    if (pending?.size === 0) this.pendingByRun.delete(record.context.runId);
    if (record.delivered) {
      const finishTerminalProjection = record.finishTerminalProjection;
      record.finishTerminalProjection = undefined;
      if (finishTerminalProjection) {
        await finishTerminalProjection(() => this.projectTerminal(record));
      } else {
        await this.projectTerminal(record);
      }
    }
  }

  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。予約は 1 レコードにつき 1 回だけ。
  // 予約した枠は finalize() で必ず消費される（消費しないと interaction-presenter の出力キューが詰まる）。
  private reserveTerminalProjection(record: QuestionRecord): void {
    record.finishTerminalProjection ??= this.options.reserveRunProjection?.(
      record.context.runId,
    );
  }

  // 【補足】確定状態に応じてカードの表示（card_status・説明文・ボタン文言）を更新する。
  // terminalDescription があれば説明文を上書きする。失敗してもログのみ（カード表示は補助的な情報のため）。
  private async projectTerminal(record: QuestionRecord): Promise<void> {
    if (!record.terminalState) return;
    const cardParamMap: Record<
      QuestionTerminalState,
      Record<string, string>
    > = {
      submitted: {
        card_status: 'submitted',
        question_desc: this.withSourceLabel(record.context, 'Submitted.'),
        form_btn_text: 'Submitted',
      },
      expired: {
        card_status: 'expired',
        question_desc: this.withSourceLabel(
          record.context,
          'This question expired. Please retry.',
        ),
        form_btn_text: 'Expired',
      },
      resolved_outside_presenter: {
        card_status: 'expired',
        question_desc: this.withSourceLabel(
          record.context,
          'Resolved outside this card.',
        ),
        form_btn_text: 'Expired',
      },
      cancelled: {
        card_status: 'cancelled',
        question_desc: this.withSourceLabel(record.context, 'Cancelled.'),
        form_btn_text: 'Cancelled',
      },
    };
    try {
      await this.options.client.updateInstance({
        outTrackId: record.outTrackId,
        cardParamMap: {
          ...cardParamMap[record.terminalState],
          ...(record.terminalDescription
            ? {
                question_desc: this.withSourceLabel(
                  record.context,
                  record.terminalDescription,
                ),
              }
            : {}),
        },
      });
    } catch (error) {
      this.options.onError?.('question card finalization', error);
    }
  }

  // 【補足】カードのフォーム入力を検証して answerKey → 回答文字列 の形に変換する。不正なら undefined。
  // - 想定外のキーが含まれていれば拒否（改ざんされたコールバック対策）
  // - 各質問に 1 つ以上の値が必須。単一選択なのに複数値なら拒否
  // - 値は定義済みの選択肢ラベルか、Other（その場合は自由入力欄が空でないこと）のみ許可
  // - 複数選択は ", " で連結する
  private parseAnswers(
    record: QuestionRecord,
    formData: Record<string, unknown>,
  ): Record<string, string> | undefined {
    const allowed = new Set(
      record.context.questions.flatMap((question) => [
        question.answerKey,
        this.otherAnswerKey(question.answerKey),
      ]),
    );
    if (Object.keys(formData).some((key) => !allowed.has(key))) {
      return undefined;
    }
    const answers: Record<string, string> = {};
    for (const question of record.context.questions) {
      const values = this.readAnswerValues(formData[question.answerKey]);
      if (values.length === 0 || (!question.multiSelect && values.length !== 1))
        return undefined;
      const optionLabels = new Set(
        question.options.map((option) => option.label),
      );
      const customValue = this.readAnswerValues(
        formData[this.otherAnswerKey(question.answerKey)],
      )[0]?.trim();
      const normalized: string[] = [];
      for (const value of values) {
        if (value === OTHER_OPTION_VALUE) {
          if (!customValue) return undefined;
          normalized.push(customValue);
        } else if (optionLabels.has(value)) {
          normalized.push(value);
        } else {
          return undefined;
        }
      }
      answers[question.answerKey] = normalized.join(', ');
    }
    return answers;
  }

  // 【補足】DingTalk のフォーム値は文字列・文字列配列・`{ value: ... }` 形式のいずれでも届きうるため、
  // 再帰的に取り出して前後空白を除いた空でない文字列配列に正規化する。
  private readAnswerValues(value: unknown): string[] {
    if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
    if (Array.isArray(value)) {
      return value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean);
    }
    if (value !== null && typeof value === 'object') {
      return this.readAnswerValues((value as Record<string, unknown>)['value']);
    }
    return [];
  }

  private otherAnswerKey(answerKey: string): string {
    return `${answerKey}_other`;
  }

  // 【補足】区切りに NUL 文字（\0）を使い、ID に含まれる文字と衝突しないようにしている。
  private scopeKey(context: ChannelUserInputRequestContext): string {
    return `${context.sessionId}\0${context.owner.id}`;
  }

  // 【補足】質問カードテンプレート（QUESTION_CARD_TEMPLATE_ID）に渡すパラメーターを組み立てる。
  // タイトル・説明は最初の質問から取り、フォームには質問ごとに「選択肢グループ（末尾に Other を追加）」と
  // 「Other 用の自由入力欄」の 2 フィールドを並べる。`!` は非 null アサーション（要素が必ずある前提）。
  private cardData(
    context: ChannelUserInputRequestContext,
  ): Record<string, unknown> {
    const first = context.questions[0]!;
    return {
      question_id: context.requestId,
      question_title: first.header,
      question_desc: this.withSourceLabel(context, first.question),
      card_status: 'pending',
      form_btn_text: 'Submit',
      selected_text: '',
      selected_values: '[]',
      form: {
        fields: context.questions.flatMap((question) => [
          {
            name: question.answerKey,
            label: question.question,
            type: question.multiSelect
              ? 'MULTI_CHECKBOX_GROUP'
              : 'CHECKBOX_GROUP',
            required: true,
            options: [
              ...question.options.map((option) => ({
                value: option.label,
                text: option.label,
              })),
              { value: OTHER_OPTION_VALUE, text: 'Other' },
            ],
          },
          {
            name: this.otherAnswerKey(question.answerKey),
            label: `${question.header}: Other`,
            type: 'TEXT',
            required: false,
            placeholder: 'Enter a custom answer when Other is selected',
          },
        ]),
      },
    };
  }

  private fallbackText(context: ChannelUserInputRequestContext): string {
    const questions = context.questions
      .map(
        (question) =>
          `- ${question.question}: ${question.options
            .map((option) => option.label)
            .join(', ')}`,
      )
      .join('\n');
    return `The interactive question could not be delivered, so this request was cancelled. Please retry.\n${questions}`;
  }

  // 【補足】出所ラベル（どのセッション/発信元からの質問か）があれば、Markdown エスケープしたうえで
  // 本文の先頭に付ける。
  private withSourceLabel(
    context: ChannelUserInputRequestContext,
    text: string,
  ): string {
    if (!context.sourceLabel) return text;
    const label = escapeDingTalkMarkdown(context.sourceLabel);
    return `${label}\n\n${text}`;
  }
}
