// 【補足】このファイルの役割: ツール実行の権限確認（「このコマンドを実行してよいか？」）を DingTalk の
// インタラクティブカードで提示し、ユーザーの選択をエージェントへ返すコントローラー。
// - present: カードを作成・配信し、タイムアウトを仕掛ける（interaction-presenter.ts の presentPermission から）。
// - claim: カードのコールバック（ボタン押下・フォーム送信）を検証して受理する（DingtalkAdapter.ts の routeCardCallback から）。
// - cancelRun: 実行終了時に未回答のカードを無効化する（interaction-presenter.ts の terminalizeRun から）。
// カードのテンプレートは質問カードと共用（QUESTION_CARD_TEMPLATE_ID）し、選択肢を CHECKBOX_GROUP として渡す。
// 権限要求の文脈（ChannelPermissionRequestContext）は @qwen-code/channel-base の ChannelBase.ts が作る。
import { randomUUID } from 'node:crypto';
import type {
  ChannelPermissionDecision,
  ChannelPermissionRequestContext,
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

// 【補足】カードの状態遷移:
// reserved（作成中）→ pending（回答待ち）→ claimed（回答を受理し処理中）→ terminal（終了）。
// 作成中に外部で決着した場合などは reserved から直接 terminal になる。
// 終了時の表示種別は approved（許可）/ denied（拒否）/ cancelled（取消）/ expired（失効）。
type PermissionCardState = 'reserved' | 'pending' | 'claimed' | 'terminal';
type PermissionCardTerminalState =
  | 'approved'
  | 'denied'
  | 'cancelled'
  | 'expired';

// 【補足】カード 1 枚の管理情報。
// - delivered: DingTalk への配信が成功したか（失敗したカードは最終表示の更新をしない）。
// - forbiddenActors: 所有者以外で操作しようとしたユーザー。2 回目以降は通知せず無視する。
// - finishTerminalProjection: interaction-presenter の reserveProjection で確保した、最終表示更新の実行枠。
// - timer: 回答待ちのタイムアウト。unsubscribe: 権限要求の決着通知（onSettled）の購読解除関数。
interface PermissionCardRecord {
  context: ChannelPermissionRequestContext;
  target: { chatId: string; isGroup: boolean };
  outTrackId: string;
  state: PermissionCardState;
  delivered: boolean;
  forbiddenActors: Set<string>;
  terminalState?: PermissionCardTerminalState;
  finishTerminalProjection?: (operation: () => Promise<void>) => Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
}

export interface PermissionCardControllerOptions {
  client: DingtalkInteractiveCardClient;
  timeoutMs: number;
  locale?: 'en' | 'zh';
  reserveRunProjection?(
    runId: string,
  ): ((operation: () => Promise<void>) => Promise<void>) | undefined;
  onError?(operation: string, error: unknown): void;
}

// 【補足】カードのフォームで選択値を入れる項目名。
const DECISION_FIELD = 'permission_decision';

// 【補足】カードの文言（英語・簡体字中国語）。`as const` で全体を読み取り専用のリテラル型にする
// （Java の static final 定数表に近い）。
const PERMISSION_CARD_COPY = {
  en: {
    title: 'Permission required',
    submit: 'Submit',
    choose: 'Choose how to continue',
    approved: { description: 'Permission approved.', button: 'Approved' },
    denied: { description: 'Permission denied.', button: 'Denied' },
    expired: {
      description: 'This permission request is no longer available.',
      button: 'Expired',
    },
    cancelled: {
      description: 'Permission request cancelled.',
      button: 'Cancelled',
    },
  },
  zh: {
    title: '需要授权',
    submit: '提交',
    choose: '请选择后续操作',
    approved: { description: '已授权。', button: '已授权' },
    denied: { description: '已拒绝授权。', button: '已拒绝' },
    expired: { description: '此授权请求已失效。', button: '已失效' },
    cancelled: { description: '授权请求已取消。', button: '已取消' },
  },
} as const;

// 【補足】3 つの Map で索引を持つ: requestId → カード、outTrackId（カード ID）→ カード、
// runId → その実行で回答待ちの requestId 集合。
export class PermissionCardController {
  private readonly byRequest = new Map<string, PermissionCardRecord>();
  private readonly byOutTrack = new Map<string, PermissionCardRecord>();
  private readonly pendingByRun = new Map<string, Set<string>>();

  constructor(private readonly options: PermissionCardControllerOptions) {}

  // 【補足】カードを提示する。手順:
  // 1. 同じ requestId の古いカードがあれば expired として終了させる。
  // 2. reserved 状態で登録し、権限要求が外部で決着したとき（端末側で回答された等）にカードを閉じる購読を張る。
  //    'resolved_outside_presenter' は「このカード以外で回答された」ので expired、それ以外は cancelled。
  // 3. カードを作成・配信する。失敗したら unsupported を返し、呼び出し側に別の提示方法を使わせる。
  // 4. 配信中に既に決着していれば最終表示に更新して終わる。そうでなければ pending にしてタイムアウトを仕掛ける。
  // 【補足】timer.unref?.() はこのタイマーだけでは Node プロセスの終了を妨げないようにする指定。
  async present(
    context: ChannelPermissionRequestContext,
    target: { chatId: string; isGroup: boolean },
  ): Promise<UserInputPresentationResult> {
    const previous = this.byRequest.get(context.requestId);
    if (previous) {
      this.reserveTerminalProjection(previous);
      await this.finalize(previous, 'expired');
    }
    const record: PermissionCardRecord = {
      context,
      target,
      outTrackId: `qwen-permission-${randomUUID()}`,
      state: 'reserved',
      delivered: false,
      forbiddenActors: new Set(),
    };
    this.byRequest.set(context.requestId, record);
    this.byOutTrack.set(record.outTrackId, record);
    const unsubscribe = context.onSettled((reason) => {
      if (record.state === 'claimed') return;
      if (record.state === 'pending') this.reserveTerminalProjection(record);
      void this.finalize(
        record,
        reason === 'resolved_outside_presenter' ? 'expired' : 'cancelled',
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
      this.options.onError?.('permission card creation', error);
      if (record.state === 'terminal') return { kind: 'presented' };
      this.discard(record);
      return { kind: 'unsupported' };
    }

    if (record.state !== 'reserved') {
      await this.projectTerminal(record);
      return { kind: 'presented' };
    }
    record.state = 'pending';
    const pending = this.pendingByRun.get(context.runId) ?? new Set<string>();
    pending.add(context.requestId);
    this.pendingByRun.set(context.runId, pending);
    record.timer = setTimeout(() => {
      void this.expire(record);
    }, this.options.timeoutMs);
    record.timer.unref?.();
    return { kind: 'presented' };
  }

  // 【補足】カードのコールバックを検証して受理する（同期処理。実際の応答は execute で後から非同期に行う）。
  // - 自分のカードでない／回答待ちでない → ignored（他のコントローラーに回す）
  // - 操作者が権限要求の所有者でない → 初回だけ forbidden（注意メッセージを送らせる）、以降は ignored
  // - フォーム内容が無い、または想定外のアクション → ignored
  // - キャンセル操作 → deny（拒否）として応答し cancelled 表示
  // - フォームの選択値を検証できたら、その決定で応答する
  // 受理した時点で state を claimed にし、同じカードへの二重回答を防ぐ。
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
    if (
      callback.hasBusinessPayload === false ||
      (!callback.isCancel &&
        callback.actionId !== 'cancel' &&
        callback.actionId !== 'submit' &&
        callback.actionId !== record.context.requestId)
    ) {
      return { kind: 'ignored', actorId: callback.actorId };
    }
    if (callback.isCancel || callback.actionId === 'cancel') {
      this.reserveTerminalProjection(record);
      record.state = 'claimed';
      return {
        kind: 'accepted',
        execute: () => this.respond(record, 'deny', 'cancelled'),
      };
    }
    const decision = this.parseDecision(record, callback.formData);
    if (!decision) return { kind: 'ignored', actorId: callback.actorId };
    this.reserveTerminalProjection(record);
    record.state = 'claimed';
    return {
      kind: 'accepted',
      execute: () => this.respond(record, decision),
    };
  }

  // 【補足】実行終了時に、その実行で回答待ちのカードをすべて cancelled で閉じる。
  // スプレッド `[...]` で集合をコピーしてから回すのは、finalize 中に元の集合が変更されるため。
  cancelRun(runId: string): void {
    const requestIds = [...(this.pendingByRun.get(runId) ?? [])];
    for (const requestId of requestIds) {
      const record = this.byRequest.get(requestId);
      if (record) {
        this.reserveTerminalProjection(record);
        void this.finalize(record, 'cancelled');
      }
    }
  }

  // 【補足】権限要求に決定を返す。respond() が false（既に別経路で決着済み）なら expired 表示にする。
  // `terminalState ?? (...)` は明示された終了種別を優先し、無ければ決定から approved / denied を決める。
  private async respond(
    record: PermissionCardRecord,
    decision: ChannelPermissionDecision,
    terminalState?: PermissionCardTerminalState,
  ): Promise<void> {
    try {
      const accepted = await record.context.respond(decision);
      await this.finalize(
        record,
        accepted
          ? (terminalState ?? (decision === 'deny' ? 'denied' : 'approved'))
          : 'expired',
      );
    } catch (error) {
      this.options.onError?.('permission response', error);
      await this.finalize(record, 'expired');
    }
  }

  // 【補足】タイムアウト時: 安全側に倒して deny（拒否）で応答し、カードを expired 表示にする。
  private async expire(record: PermissionCardRecord): Promise<void> {
    if (record.state !== 'pending') return;
    this.reserveTerminalProjection(record);
    record.state = 'claimed';
    const response = record.context.respond('deny').catch((error) => {
      this.options.onError?.('expired permission cancellation', error);
    });
    await this.finalize(record, 'expired');
    await response;
  }

  // 【補足】カードを終了状態にして索引から外し、配信済みならカードの表示を最終状態へ更新する。
  // 予約枠（finishTerminalProjection）があればその順番で、無ければ即座に更新する。2 回目以降の呼び出しは何もしない。
  private async finalize(
    record: PermissionCardRecord,
    terminalState: PermissionCardTerminalState,
  ): Promise<void> {
    if (record.state === 'terminal') return;
    record.state = 'terminal';
    record.terminalState = terminalState;
    this.removeRecord(record);
    if (!record.delivered) return;
    const finishTerminalProjection = record.finishTerminalProjection;
    record.finishTerminalProjection = undefined;
    if (finishTerminalProjection) {
      await finishTerminalProjection(() => this.projectTerminal(record));
    } else {
      await this.projectTerminal(record);
    }
  }

  // 【補足】配信に失敗したカードを、表示更新なしで破棄する。
  private discard(record: PermissionCardRecord): void {
    if (record.state === 'terminal') return;
    record.state = 'terminal';
    this.removeRecord(record);
  }

  private removeRecord(record: PermissionCardRecord): void {
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    record.unsubscribe?.();
    record.unsubscribe = undefined;
    this.byRequest.delete(record.context.requestId);
    this.byOutTrack.delete(record.outTrackId);
    const pending = this.pendingByRun.get(record.context.runId);
    pending?.delete(record.context.requestId);
    if (pending?.size === 0) this.pendingByRun.delete(record.context.runId);
  }

  // 【補足】まだ予約枠を持っていなければ確保する。`??=` は左辺が null/undefined のときだけ代入する演算子。
  private reserveTerminalProjection(record: PermissionCardRecord): void {
    record.finishTerminalProjection ??= this.options.reserveRunProjection?.(
      record.context.runId,
    );
  }

  // 【補足】カードの変数（card_status / question_desc / form_btn_text）を終了種別に応じた値で更新する。
  // テンプレート側は card_status を見てボタンを無効化するなどの表示切り替えを行う【推測】。
  private async projectTerminal(record: PermissionCardRecord): Promise<void> {
    if (!record.terminalState) return;
    const copy = PERMISSION_CARD_COPY[this.options.locale ?? 'en'];
    const cardParamMap: Record<
      PermissionCardTerminalState,
      Record<string, string>
    > = {
      approved: {
        card_status: 'approved',
        question_desc: copy.approved.description,
        form_btn_text: copy.approved.button,
      },
      denied: {
        card_status: 'denied',
        question_desc: copy.denied.description,
        form_btn_text: copy.denied.button,
      },
      expired: {
        card_status: 'expired',
        question_desc: copy.expired.description,
        form_btn_text: copy.expired.button,
      },
      cancelled: {
        card_status: 'cancelled',
        question_desc: copy.cancelled.description,
        form_btn_text: copy.cancelled.button,
      },
    };
    try {
      await this.options.client.updateInstance({
        outTrackId: record.outTrackId,
        cardParamMap: cardParamMap[record.terminalState],
      });
    } catch (error) {
      this.options.onError?.('permission card finalization', error);
    }
  }

  // 【補足】フォームデータから決定を取り出す。項目が DECISION_FIELD の 1 つだけ、選択値もちょうど 1 つで、
  // かつ権限要求が提示した選択肢（context.decisions）に含まれる場合だけ受理する（不正な値で許可させないため）。
  private parseDecision(
    record: PermissionCardRecord,
    formData: Record<string, unknown>,
  ): ChannelPermissionDecision | undefined {
    if (
      Object.keys(formData).length !== 1 ||
      !Object.prototype.hasOwnProperty.call(formData, DECISION_FIELD)
    ) {
      return undefined;
    }
    const values = this.readValues(formData[DECISION_FIELD]);
    if (values.length !== 1) return undefined;
    const decision = values[0] as ChannelPermissionDecision;
    return record.context.decisions.some(
      (candidate) => candidate.kind === decision,
    )
      ? decision
      : undefined;
  }

  // 【補足】フォーム値は文字列・文字列配列・{ value: ... } のいずれの形でも届きうるので、再帰的に文字列配列へ正規化する。
  private readValues(value: unknown): string[] {
    if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
    if (Array.isArray(value)) {
      return value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean);
    }
    if (value !== null && typeof value === 'object') {
      return this.readValues((value as Record<string, unknown>)['value']);
    }
    return [];
  }

  // 【補足】カード作成時の変数。タイトル・説明（権限要求のタイトル）・状態 pending・選択肢フォームを渡す。
  private cardData(
    context: ChannelPermissionRequestContext,
  ): Record<string, unknown> {
    const copy = PERMISSION_CARD_COPY[this.options.locale ?? 'en'];
    return {
      question_id: context.requestId,
      question_title: copy.title,
      question_desc: context.title,
      card_status: 'pending',
      form_btn_text: copy.submit,
      selected_text: '',
      selected_values: '[]',
      form: {
        fields: [
          {
            name: DECISION_FIELD,
            label: copy.choose,
            type: 'CHECKBOX_GROUP',
            required: true,
            options: context.decisions.map((decision) => ({
              value: decision.kind,
              text: decision.label,
            })),
          },
        ],
      },
    };
  }
}
