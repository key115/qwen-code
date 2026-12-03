/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { parseToolResult } from '../contracts.js';
import type { GeneratedDocument } from '../contracts.js';
import type { ViewSurface } from './surface.js';
import { isUiEffect } from './runtime-contract.js';
import type {
  InputValues,
  UiEffect,
  UiEvent,
  UiWorkerRequest,
  UiWorkerResponse,
} from './runtime-contract.js';

// 【補足】このファイルの役割: 1 枚のカード（1 アクティベーション）のライフサイクルを管理する ViewController。
// App のメインスレッドで動き、次の 3 者の間を取り持つ:
//   - ホスト（MCP Apps）: main.ts 経由でツール結果を receive() に渡してくる
//   - ViewSurface（surface.ts）: iframe への HTML 描画・入力値の読み取り・パッチ適用
//   - Web Worker（worker.ts → runtime.ts）: 生成 JS の実行
// 主な責務:
//   1. ツール結果を検証し、iframe のマウントと Worker 起動を並行して行い、'init' を送る
//   2. ユーザー操作をキュー（最大 16 件。同じコントロールの連続 input は 1 件に合体）に積み、Worker へ 1 件ずつ送る
//   3. Worker の応答（パッチ）を ViewSurface に適用し、「最新の入力に対して適用済みか」を入力リビジョン番号で追跡する
//   4. 状態保存（ui.state）・コピー/ダウンロード（effect）をホストへ中継する
//   5. 監視タイマー（起動 5 秒・イベント 1 秒）で応答しない Worker を失敗扱いにする
//   6. 状態変化のたびに onStatus で ViewState を main.ts に通知し、画面の状態表示を更新させる
// 用語: 「入力リビジョン（inputRevision）」= 入力値が変わるたびに 1 増える番号。応答がどのリビジョンの入力に基づくか
// （baseInputRevision）と比べ、ユーザーが処理中に値を変えたかを判定する。

// 【補足】カードの段階: waiting（結果待ち）→ starting（初期化中）→ ready（最新入力に適用済み）/ running（処理中）/
// dirty（入力が変わったが未適用）。stopped（停止）と error（失敗）は終端で、以後は何も処理しない。
type Phase =
  | 'waiting'
  | 'starting'
  | 'ready'
  | 'running'
  | 'dirty'
  | 'stopped'
  | 'error';
// 【補足】main.ts へ通知する表示用の状態。viewAvailable は初期化が済んで iframe を見せてよいか、
// lastUpdate は直近の結果の扱い（applied = 最新入力に適用 / superseded = 古い結果として破棄 / outdated = 表示は更新したが入力が既に新しい）、
// rejectedEvents はキュー満杯で捨てたイベント数。
export interface ViewState {
  phase: Phase;
  viewAvailable: boolean;
  lastUpdate?: 'applied' | 'superseded' | 'outdated';
  rejectedEvents: number;
  /** The last click's copy or download was dropped: values had changed. （直前のクリックのコピー/ダウンロードは、値が変わっていたため破棄された） */
  effectDropped?: boolean;
  error?: string;
}
// 【補足】event() の戻り値。イベントがキューに入った/合体した/満杯で拒否/まだ準備前で無視/終端状態で無視 のどれか。
export type EventAdmission =
  | 'accepted'
  | 'coalesced'
  | 'rejected-full'
  | 'ignored-not-ready'
  | 'ignored-terminal';
// 【補足】「適用済みパラメーター」のスナップショット（バージョン 1 形式）。continuation.ts でセッションへ送る JSON の中身になる。
// どのドキュメント・どのアクティベーション（このカードの起動ごとのランダム ID）・どの応答（appliedSequence）で
// 適用されたかを含む。Readonly<...> は全プロパティを読み取り専用にする型（Java の不変オブジェクトに相当。実行時は Object.freeze で担保）。
export type AppliedParametersV1 = Readonly<{
  schemaVersion: 1;
  documentId: string;
  activationId: string;
  appliedSequence: number;
  baseInputRevision: number;
  inputRevision: number;
  inputs: Readonly<
    Record<string, Readonly<{ value: string; checked: boolean }>>
  >;
}>;
// 【補足】captureSnapshot() の結果。送れる状態なら ok: true とスナップショット、そうでなければ理由
// （not-ready = 初期化前 / busy = 処理中 / dirty = 未適用の変更あり / stopped・error = 終端）。
export type CaptureResult =
  | Readonly<{
      ok: true;
      snapshot: AppliedParametersV1;
      rejectedEvents: number;
    }>
  | Readonly<{
      ok: false;
      reason: 'not-ready' | 'busy' | 'dirty' | 'stopped' | 'error';
    }>;
// 【補足】実装は main.ts の stateHost（ホストへの独自リクエストで読み書きする）。既定値は「何も保存しない」実装。
/** Where a card's saved state comes from and where each change goes. （カードの保存状態の読み込み元と、変更の保存先） */
export interface ViewStateHost {
  /** JSON text of the saved state, or null; rejects when it cannot be read. （保存状態の JSON 文字列か null。読めないときは reject する） */
  load(document: GeneratedDocument): Promise<string | null>;
  save(json: string): void;
}
// 【補足】Pick<Worker, ...> は Worker 型から必要なメンバーだけを抜き出した型。テストで偽物の Worker を差し込みやすくする。
type ViewWorker = Pick<
  Worker,
  'postMessage' | 'terminate' | 'onmessage' | 'onerror'
>;

// 【補足】入力スナップショットの深いコピー（value と checked だけを持つ新しいオブジェクト）。
// 外から渡されたオブジェクトを後で書き換えられても、保持している値が変わらないようにする。
function copyInputs(inputs: InputValues): InputValues {
  return Object.fromEntries(
    Object.entries(inputs).map(([id, input]) => [
      id,
      { value: input.value, checked: input.checked },
    ]),
  );
}

// 【補足】2 つの入力スナップショットが同じ ID 集合・同じ値かを比較する。
function sameInputs(left: InputValues, right: InputValues): boolean {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([id, input]) =>
        Object.hasOwn(right, id) &&
        input.value === right[id].value &&
        input.checked === right[id].checked,
    )
  );
}

export class ViewController {
  // 【補足】主なフィールド:
  // - terminal: 'stopped' / 'error' になったら以後のすべての処理を無視する（終端状態）
  // - sequence: Worker へ送った要求の通し番号。応答の sequence が最新と一致しなければ無視する
  // - timer: 監視タイマー（watch() で設定）。期限内に応答が無ければ fail() する
  // - queue: Worker へ未送信のイベント。inflight: 送信済みで応答待ちの要求（同時に 1 件だけ）
  // - inputs / inputRevision: 最後に観測した入力値と、そのリビジョン番号
  // - applied: 最新の「適用済みパラメーター」スナップショット
  // - activationId: このカード起動ごとのランダム ID（ページを開き直すと変わる）
  private documentId?: string;
  private worker?: ViewWorker;
  private terminal?: 'stopped' | 'error';
  private error?: string;
  private initialized = false;
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly queue: UiEvent[] = [];
  private inflight?: {
    request: UiWorkerRequest;
    baseInputRevision: number;
  };
  private inputs?: InputValues;
  private inputRevision = 0;
  private applied?: AppliedParametersV1;
  private lastUpdate?: ViewState['lastUpdate'];
  private rejectedEvents = 0;
  private effectDropped = false;
  private readonly activationId = Array.from(
    crypto.getRandomValues(new Uint32Array(4)),
    (value) => value.toString(16),
  ).join('-');

  // 【補足】コンストラクター引数に private readonly を付けると、その名前のフィールド宣言と代入を兼ねる
  // （TypeScript のパラメータープロパティ。Java でフィールド + コンストラクター代入を書くのと同じ効果）。
  // コールバック: onDocument = ドキュメント受信時（タイトル/要約表示）、onStatus = 状態変化時、onEffect = コピー/ダウンロード実行時。
  // 生成は main.ts（実ブラウザ用の依存を注入）、テストでは偽物を注入する。
  constructor(
    private readonly surface: Pick<
      ViewSurface,
      'mount' | 'inputs' | 'apply' | 'stop'
    >,
    private readonly createWorker: () => Promise<ViewWorker>,
    private readonly onDocument: (document: GeneratedDocument) => void,
    private readonly onStatus: (state: ViewState) => void,
    private readonly state: ViewStateHost = {
      load: async () => null,
      save: () => {},
    },
    private readonly onEffect: (effect: UiEffect) => void = () => {},
  ) {}

  // 【補足】ホストから届いたツール結果を受け取る（main.ts の 'toolresult' イベントから呼ばれる）。手順:
  //   1. parseToolResult() で検証。同じ documentId の再送は無視、別ドキュメントが来たらエラー（1 カード = 1 ドキュメント）
  //   2. 保存状態の読み込みを開始しつつ、iframe へのマウントと Worker 作成を Promise.all で並行実行（起動監視 5 秒）
  //   3. 保存状態の読み込み完了を待ち、Worker の onmessage / onerror を設定
  //   4. 現在の入力値と保存状態を添えて 'init' を送る
  // 各 await の後で terminal を確認するのは、待っている間に停止・失敗した場合に処理を続けないため。
  async receive(result: unknown): Promise<void> {
    if (this.terminal) return;
    try {
      const document = parseToolResult(result);
      if (this.documentId === document.documentId) return;
      if (this.documentId)
        throw new Error('This card changed unexpectedly. Open a new view.');
      this.documentId = document.documentId;
      this.onDocument(document);
      this.publish();
      // A card whose state cannot be read starts without it; the host shows
      // that nothing is saved. The load has its own time limit.
      //
      // 日本語
      // 状態を読めなかったカードは状態なしで開始する（何も保存されていないことはホストが表示する）。
      // 読み込みには独自の時間制限がある（main.ts の STATE_LOAD_TIMEOUT_MS）。
      const saved = this.state.load(document).catch(() => null);
      this.watch(5_000);
      const [inputs, worker] = await Promise.all([
        this.surface.mount(document.html, document.css),
        this.createWorker().then((worker) => {
          if (this.terminal) worker.terminate();
          else this.worker = worker;
          return worker;
        }),
      ]);
      if (this.terminal) return;
      clearTimeout(this.timer);
      const state = await saved;
      if (this.terminal) return;
      this.watch(5_000);
      // 【補足】Worker からの応答処理。処理順:
      //   1. 終端・応答待ちなし・別 Worker・古い sequence の応答は無視
      //   2. error 応答なら失敗扱い。execution の種類や state/effect の形が要求と合わなければ不正応答として失敗
      //   3. 適用直前の入力を観測し（リビジョン更新）、ViewSurface.apply() でパッチを適用。
      //      apply は「要求を送った時点の入力」と現在の入力を比べ、ユーザーの新しい編集を上書きしそうなら丸ごと破棄（superseded）する
      //   4. 状態保存（あれば）→ 適用後の入力を観測 → 送信時のリビジョンと適用直前のリビジョンが同じなら
      //      「最新入力に適用済み」として applied スナップショットを更新、違えば outdated
      //   5. クリック由来の effect は、最新入力に適用できたときだけホストへ渡す
      //   6. 監視タイマーを止め、次のキューを送る
      worker.onmessage = (message: MessageEvent<UiWorkerResponse>) => {
        if (this.terminal || !this.inflight || this.worker !== worker) return;
        const response = message.data;
        if (response?.sequence !== this.sequence) return;
        try {
          if ('error' in response) {
            this.fail(response.error);
            return;
          }
          const { request, baseInputRevision } = this.inflight;
          if (
            (request.type === 'init'
              ? response.execution !== 'initialized'
              : !['handled', 'unhandled'].includes(response.execution)) ||
            (response.state !== undefined &&
              typeof response.state !== 'string') ||
            (response.effect !== undefined && !isUiEffect(response.effect))
          ) {
            throw new Error('Invalid execution result.');
          }
          this.observeInputs(this.surface.inputs());
          const preApplyInputRevision = this.inputRevision;
          const outcome = this.surface.apply(response.patches, request.inputs);
          if (outcome.kind === 'stopped') {
            this.stop();
            return;
          }
          // Persist only validated rounds, including superseded patches.
          // （保存するのは検証を通ったラウンドの状態だけ。パッチが superseded で破棄された場合も状態は保存する）
          if (response.state !== undefined) this.state.save(response.state);
          this.observeInputs(outcome.inputs);
          let current = false;
          if (outcome.kind === 'superseded') {
            this.lastUpdate = 'superseded';
          } else if (response.execution !== 'unhandled') {
            if (baseInputRevision === preApplyInputRevision) {
              current = true;
              const inputs = copyInputs(outcome.inputs);
              for (const input of Object.values(inputs)) Object.freeze(input);
              this.applied = Object.freeze({
                schemaVersion: 1,
                documentId: this.documentId!,
                activationId: this.activationId,
                appliedSequence: response.sequence,
                baseInputRevision,
                inputRevision: this.inputRevision,
                inputs: Object.freeze(inputs),
              });
              this.lastUpdate = 'applied';
            } else {
              this.lastUpdate = 'outdated';
            }
          }
          // Only the App's own click request can carry an effect, and only
          // with the values the user sees; a stale copy or export is wrong.
          //
          // 日本語
          // エフェクト（コピー/ダウンロード）を伴えるのは App 自身が送ったクリック要求だけで、しかもユーザーが
          // 見ている値に基づく場合に限る。古い値をコピー/エクスポートするのは誤りだから。
          // 【補足】破棄した場合は effectDropped を立て、main.ts が「値が変わったのでもう一度クリックして」と表示する。
          if (
            response.effect &&
            request.type === 'event' &&
            request.event.type === 'click'
          ) {
            this.effectDropped = !current;
            if (current) this.onEffect(response.effect);
          }
          if (request.type === 'init') this.initialized = true;
          clearTimeout(this.timer);
          this.inflight = undefined;
          this.next();
        } catch {
          this.fail('The generated view returned an invalid update.');
        }
      };
      worker.onerror = () => {
        if (!this.terminal && this.worker === worker)
          this.fail('The view runtime failed. The summary is still available.');
      };
      this.observeInputs(inputs);
      this.observeInputs(this.surface.inputs());
      this.send({
        type: 'init',
        sequence: ++this.sequence,
        javascript: document.javascript,
        inputs: this.inputs!,
        state,
      });
      this.publish();
    } catch (error) {
      this.fail(
        error instanceof Error
          ? error.message
          : 'The saved view is invalid or unsupported.',
      );
    }
  }

  // 【補足】iframe 内のユーザー操作を受け付ける（surface.ts のイベントリスナー → main.ts 経由で呼ばれる）。
  // 直前のキュー末尾が同じコントロールの input イベントなら置き換えて合体（スライダーを動かし続けた場合など）、
  // それ以外はキュー長 16 未満なら追加、満杯なら拒否して rejectedEvents を数える。最後に next() で送信を試みる。
  event(event: UiEvent): EventAdmission {
    if (this.terminal) return 'ignored-terminal';
    if (!this.worker || !this.inputs) return 'ignored-not-ready';
    try {
      this.observeInputs(this.surface.inputs());
    } catch {
      this.fail('The view could not read its current inputs.');
      return 'ignored-terminal';
    }
    const last = this.queue.at(-1);
    let admission: EventAdmission;
    if (
      event.type === 'input' &&
      last?.type === 'input' &&
      last.id === event.id
    ) {
      this.queue[this.queue.length - 1] = event;
      admission = 'coalesced';
    } else if (this.queue.length < 16) {
      this.queue.push(event);
      admission = 'accepted';
    } else {
      this.rejectedEvents++;
      admission = 'rejected-full';
    }
    this.next();
    return admission;
  }

  // 【補足】応答待ちが無ければキューの先頭を取り出して Worker に送る。イベントの value/checked は
  // キュー投入時ではなく「送信時点」の入力値で上書きする（ハンドラーが常に最新の値を読めるように）。
  private next(): void {
    if (this.terminal) return;
    if (!this.inflight) {
      const event = this.queue.shift();
      if (event) {
        try {
          const inputs = this.surface.inputs();
          this.observeInputs(inputs);
          const input = inputs[event.id];
          this.send({
            type: 'event',
            sequence: ++this.sequence,
            event: {
              ...event,
              value: input?.value ?? '',
              checked: input?.checked ?? false,
            },
            inputs,
          });
        } catch {
          this.fail('The view could not read its current inputs.');
          return;
        }
      }
    }
    this.publish();
  }

  // 【補足】要求を inflight として記録してから Worker に送る。送信時の入力リビジョン（baseInputRevision）も保存し、
  // 応答時に「処理中に入力が変わったか」を判定できるようにする。イベントの監視タイマーは 1 秒。
  private send(request: UiWorkerRequest): void {
    this.inflight = {
      request: { ...request, inputs: copyInputs(request.inputs) },
      baseInputRevision: this.inputRevision,
    };
    if (request.type === 'event') this.watch(1_000);
    try {
      this.worker!.postMessage(this.inflight.request);
    } catch {
      this.fail('The view runtime could not receive an interaction.');
    }
  }

  // 【補足】セッションへ送るための「適用済みパラメーター」を取得する（main.ts の continueWithParameters() / syncContext() から呼ばれる）。
  // 処理中・未適用の変更がある場合は送らない。表示と送信内容が食い違わないことを保証するため。
  captureSnapshot(): CaptureResult {
    if (this.terminal)
      return Object.freeze({ ok: false, reason: this.terminal });
    if (!this.initialized)
      return Object.freeze({ ok: false, reason: 'not-ready' });
    try {
      this.observeInputs(this.surface.inputs());
    } catch {
      this.fail('The view could not read its current inputs.');
      return Object.freeze({ ok: false, reason: 'error' });
    }
    this.publish();
    if (this.inflight || this.queue.length)
      return Object.freeze({ ok: false, reason: 'busy' });
    if (!this.applied || this.applied.inputRevision !== this.inputRevision)
      return Object.freeze({ ok: false, reason: 'dirty' });
    return Object.freeze({
      ok: true,
      snapshot: this.applied,
      rejectedEvents: this.rejectedEvents,
    });
  }

  // 【補足】入力値を観測し、前回と違えばリビジョンを 1 進める。
  private observeInputs(inputs: InputValues): void {
    if (this.inputs && !sameInputs(this.inputs, inputs)) this.inputRevision++;
    this.inputs = copyInputs(inputs);
  }

  // 【補足】現在の内部状態から phase を決めて onStatus に通知する。判定の優先順位:
  // 終端 > ドキュメント未受信（waiting）> 未初期化（starting）> 処理中（running）> 適用済みと入力が一致（ready）> それ以外（dirty）。
  private publish(): void {
    const phase = this.terminal
      ? this.terminal
      : !this.documentId
        ? 'waiting'
        : !this.initialized
          ? 'starting'
          : this.inflight || this.queue.length
            ? 'running'
            : this.applied?.inputRevision === this.inputRevision
              ? 'ready'
              : 'dirty';
    this.onStatus({
      phase,
      viewAvailable: this.initialized,
      lastUpdate: this.lastUpdate,
      rejectedEvents: this.rejectedEvents,
      ...(this.effectDropped ? { effectDropped: true } : {}),
      error: this.error,
    });
  }

  // 【補足】監視タイマーを（張り直して）設定する。期限までに応答が無ければ実行時間超過として失敗させる。
  // Worker 内部の 250 ms 制限が効かないほど固まった場合の最終手段（Worker は terminate される）。
  private watch(milliseconds: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.fail('The view exceeded its execution time limit.'),
      milliseconds,
    );
  }

  // 【補足】失敗として終端化する（メッセージは 240 文字まで）。stop() は利用者による停止で、終端の種類だけが異なる。
  fail(message: string): void {
    if (this.terminal) return;
    this.terminal = 'error';
    this.error = message.slice(0, 240);
    this.dispose();
    this.publish();
  }

  stop(): void {
    if (this.terminal) return;
    this.terminal = 'stopped';
    this.dispose();
    this.publish();
  }

  // 【補足】終端化時の後始末。タイマー停止・キュー破棄・Worker のハンドラー解除と強制終了・iframe の操作停止を行う。
  private dispose(): void {
    clearTimeout(this.timer);
    this.queue.length = 0;
    this.inflight = undefined;
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = undefined;
    }
    this.surface.stop();
  }
}
