/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Result backflow: takes normalized backend happenings and injects them into
 * the realtime conversation at safe moments.
 *
 * Spoken/detail split: every item lands as silent context (the model can
 * answer follow-ups from it), and speech-worthy items additionally trigger a
 * short verbatim spoken line.
 *
 * The injection window is closed while any of these hold:
 *  1. the user is speaking (VAD),
 *  2. a realtime response is in flight,
 *  3. Host playback has started but has not completed.
 * The negotiated Host playback protocol supplies the receipts used for (3).
 *
 * 日本語
 * 結果の逆流（result backflow）: バックエンド（コーディングエージェント等）で起きた出来事を正規化したものを受け取り、
 * リアルタイム音声会話へ「安全なタイミング」で注入する。
 *
 * 発話/詳細の分離（spoken/detail split）: すべての項目は無音のコンテキスト（silent context）として注入され
 * （モデルは後続の質問にその内容で答えられる）、読み上げる価値のある項目だけは追加で
 * 短い一字一句そのままの発話（verbatim spoken line）を発生させる。
 *
 * 次のいずれかが成立している間、注入ウィンドウ（injection window）は閉じている:
 *  1. ユーザーが話している（VAD = 音声区間検出 Voice Activity Detection）
 *  2. リアルタイム応答（realtime response）が生成中
 *  3. Host（音声を再生するクライアント側）の再生が始まったがまだ完了していない
 * (3) の判定に使う受領通知（receipt）は、ネゴシエーション済みの Host 再生プロトコルから届く。
 *
 * 【補足】このファイルの役割: 音声通話中に「ジョブ完了」「進捗」「権限確認」などをモデルへ伝えるキュー兼スケジューラ。
 * - 呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts（LiveSession が通話ごとに
 *   new Injector({ sink }) を作り、Realtime のイベントに応じて note*() を呼び、バックエンドのイベントを enqueue() する）。
 * - sink（出力先）は live-session.ts の injectContext / injectSpeech / injectProactiveEvent に繋がり、
 *   最終的に Realtime API（音声 LLM）の WebSocket へ送られる。
 * - なぜ必要か: ユーザーが話している最中やモデルが喋っている最中に割り込んで注入すると、
 *   会話が途切れたり応答が重複したりする。そこで「静かになったら送る」制御をここに集約している。
 * - テスト: injector.test.ts
 */

// 【補足】各種しきい値:
// - QUIET_GAP_MS: Host の再生完了後、この時間（ms）静かになってから注入する（話し終わり直後にかぶせないため）。
// - RECHECK_MIN_MS: タイマーで再確認するときの最小間隔。極端に短いタイマーの連発を防ぐ。
// - PROGRESS_THROTTLE_MS: 同じジョブの進捗（progress）通知は 5 分に 1 回までに間引く。
// - MAX_SPOKEN_CHARS: 1 回に読み上げる文字数の上限（長すぎる発話を防ぐ）。
// - MAX_CONTEXT_CHARS: 1 回に注入する無音コンテキストの文字数上限（コンテキストウィンドウの圧迫を防ぐ）。
const QUIET_GAP_MS = 800;
const RECHECK_MIN_MS = 100;
const PROGRESS_THROTTLE_MS = 5 * 60_000;
const MAX_SPOKEN_CHARS = 280;
const MAX_CONTEXT_CHARS = 6_000;

// 【補足】注入項目の種類（文字列リテラルのユニオン型。Java の enum に近いが実体はただの文字列）。
// - complete: ジョブ完了 / progress: 進捗 / permission: 権限確認の依頼 / error: エラー
// - speak: 読み上げ依頼 / control: デーモンからの制御テキスト（受領確認が必要）
// - proactive: モデル自身が発話内容を組み立てる能動的なお知らせ（Proactive announcement）
// control と proactive は通常のバッチにまとめず、1 件ずつ独立に送る（flush() 参照）。
export type InjectorItemKind =
  | 'complete'
  | 'progress'
  | 'permission'
  | 'error'
  | 'speak'
  | 'control'
  | 'proactive';

// 【補足】キューに積まれる 1 件分の注入データ。`?` 付きプロパティは省略可能（undefined になり得る）。
export interface InjectorItem {
  kind: InjectorItemKind;
  /** Silent context body (without prefix). （無音コンテキストの本文。接頭辞は含まない） */
  context: string;
  /** Verbatim spoken line; omitted items inject silently. （そのまま読み上げる一文。省略時は無音で注入のみ） */
  spoken?: string;
  // 【補足】バックエンドのジョブを識別するハンドル。進捗の間引きキー（progressKeyOf）にも使われる。
  jobHandle?: string;
  /** For permission  jobHandle?: string;
  /** For permission items: lets a remote resolution retract the ask. （権限項目用: 別の場所で解決されたときに依頼を取り消せるようにする ID） */
  requestId?: string;
  /** Stable scheduler delivery id for a queued Proactive announcement. （キュー内の Proactive お知らせを識別する、スケジューラ側の安定した配信 ID） */
  deliveryId?: string;
  /** Daemon-owned text receipt, acknowledged only after full context delivery. （デーモンが管理するテキスト受領 ID。コンテキストを最後まで届けた後にだけ受領扱いにする） */
  controlId?: string;
}

// 【補足】Injector の出力先。Injector 自身は通信を知らず、このインターフェース経由で送信を依頼する
// （依存性の注入。テストではモックの sink を渡せる）。各メソッドが false を返すと「送れなかった」とみなし、
// Injector は項目をキューに戻して後で再試行する。
export interface InjectorSink {
  /** Silent context injection; false when the transport refused. （無音コンテキストの注入。通信路が拒否したら false） */
  injectContext(text: string): boolean;
  /** Verbatim speech request; false when the transport refused. （そのまま読み上げる発話の依頼。通信路が拒否したら false） */
  injectSpeech(text: string): boolean;
  /** A model-authored Proactive response request; false when refused. （モデルが文面を作る Proactive 応答の依頼。拒否されたら false） */
  injectProactive?(text: string): boolean;
  // 【補足】注入成功後のフック（任意）。live-session.ts ではログ出力や control 受領の削除に使う。
  onInjected?(item: InjectorItem, spoken: boolean): void;
}

// 【補足】コンストラクタ引数。now はテストで時刻を差し替えるため、残りはしきい値の上書き用（省略時は既定値）。
export interface InjectorOptions {
  sink: InjectorSink;
  now?: () => number;
  quietGapMs?: number;
  progressThrottleMs?: number;
}

/**
 * Progress-throttle key: the job handle when the item has one, otherwise the
 * item's full context (the map is per-call and bounded in practice).
 *
 * 日本語
 * 進捗の間引き（throttle）に使うキー: 項目にジョブハンドルがあればそれ、無ければ項目のコンテキスト全文
 * （このマップは呼び出し単位で、実用上サイズは限られる）。
 */
function progressKeyOf(item: InjectorItem): string {
  return item.jobHandle ?? `ctx:${item.context}`;
}

// 【補足】注入キューとウィンドウ状態を管理するクラス。1 通話（LiveSession の active context）につき 1 インスタンス。
// 全体の流れ:
//   1. live-session.ts が Realtime/Host のイベントに応じて note*() を呼び、ウィンドウの開閉状態を更新する。
//   2. バックエンドの出来事は enqueue() でキューに積まれる。
//   3. 状態が変わるたびに poke() が呼ばれ、ウィンドウが開いていれば flush() で送信、
//      静寂待ち中ならタイマーで再確認、閉じていれば次の状態シグナルを待つ。
// Node.js はシングルスレッドのイベントループなので、Java のような排他制御（synchronized）は不要だが、
// sink 呼び出しの中から同期的に note*() が呼ばれる再入（re-entrancy）には flushing フラグで備えている。
export class Injector {
  private readonly sink: InjectorSink;
  private readonly now: () => number;
  private readonly quietGapMs: number;
  private readonly progressThrottleMs: number;

  // 【補足】状態フィールド:
  // - queue: 送信待ちの項目（先頭から順に処理）
  // - speechInProgress: ユーザーが発話中（VAD が発話開始を検出してから入力確定まで）
  // - responseInFlight: Realtime の応答が生成中（response.created 〜 response.done）
  // - directResponsePending: ユーザー入力の確定直後で、それに対する応答がまだ作られていない
  // - responseRequestPending: こちらが発話を依頼済みで、応答作成通知をまだ受け取っていない
  // - playbackInProgress / playbackCompletedAt: Host 側の音声再生中フラグと、再生完了時刻（静寂待ちの起点）
  // - proactiveCycle: 送信済みの Proactive 項目が「応答生成完了」と「再生完了」の両方を終えるまでの追跡状態。
  //   これが存在する間はウィンドウを閉じ、次の項目が割り込まないようにする。
  // - lastProgressAt: 進捗の間引き用、キーごとの最終受付時刻
  // - timer: 再確認用の setTimeout ハンドル / disposed: 破棄済み / flushing: poke() の再入防止
  private queue: InjectorItem[] = [];
  private speechInProgress = false;
  private responseInFlight = false;
  private directResponsePending = false;
  private responseRequestPending = false;
  private playbackInProgress = false;
  private playbackCompletedAt = 0;
  private proactiveCycle:
    | {
        deliveryId?: string;
        responseStarted: boolean;
        responseDone: boolean;
        playbackStarted: boolean;
        playbackDone: boolean;
      }
    | undefined;
  private lastProgressAt = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private flushing = false;

  constructor(options: InjectorOptions) {
    this.sink = options.sink;
    this.now = options.now ?? Date.now;
    this.quietGapMs = options.quietGapMs ?? QUIET_GAP_MS;
    this.progressThrottleMs =
      options.progressThrottleMs ?? PROGRESS_THROTTLE_MS;
  }

  // -- window state signals (fed by the orchestrator) ----------------------
  // -- ウィンドウ状態のシグナル（オーケストレーター = live-session.ts から供給される） --

  // 【補足】ユーザーが話し始めた（VAD の speech started）ときに呼ばれる。
  // 戻り値は「その時点で出力音声が再生中だったか」。true なら呼び出し側（live-session.ts）は
  // バージイン（barge-in = ユーザーがモデルの発話に割り込むこと）として応答のキャンセル処理を行う。
  noteSpeechStarted(): boolean {
    const outputWasPlaying = this.playbackInProgress;
    this.playbackInProgress = false;
    this.playbackCompletedAt = 0;
    this.speechInProgress = true;
    // Barge-in semantics: pending progress is stale the moment the user
    // speaks; conclusions and permission asks stay queued. A dropped item
    // was never delivered, so its throttle stamp must not stand — the job's
    // next progress report may come well within the window.
    //
    // 日本語
    // バージインの扱い: ユーザーが話した瞬間に、未送信の進捗（progress）は古い情報になるので捨てる。
    // 結論（完了など）や権限確認はキューに残す。捨てた項目は一度も届いていないので、
    // その間引きタイムスタンプも残してはいけない（ジョブの次の進捗報告が間引き期間内に来る可能性があるため）。
    const kept: InjectorItem[] = [];
    for (const item of this.queue) {
      if (item.kind === 'progress') {
        this.lastProgressAt.delete(progressKeyOf(item));
      } else {
        kept.push(item);
      }
    }
    this.queue = kept;
    return outputWasPlaying;
  }

  // 【補足】ユーザーの音声入力が確定した（発話終了）ときに呼ばれる。
  // responsePending=true は「この入力に対してモデルが自動で応答する予定」の意味で、
  // その応答が始まるまで proactive/control 項目の送信を控える（windowClosedForMs() 参照）。
  noteInputCommitted(responsePending = false): void {
    this.speechInProgress = false;
    this.directResponsePending = responsePending;
    this.poke();
  }

  // 【補足】Realtime 側で応答の生成が始まった。authority はその応答の発生源で、
  // 'proactive' なら現在の Proactive サイクルの「応答開始」を記録する。
  noteResponseCreated(authority?: string): void {
    this.directResponsePending = false;
    this.responseRequestPending = false;
    this.responseInFlight = true;
    if (authority === 'proactive' && this.proactiveCycle) {
      this.proactiveCycle.responseStarted = true;
    }
  }

  // 【補足】応答の生成が終わった。Proactive サイクルなら「応答完了」を記録し、再生も完了済みならサイクルを閉じる。
  noteResponseDone(authority?: string): void {
    this.responseInFlight = false;
    if (authority === 'proactive' && this.proactiveCycle) {
      this.proactiveCycle.responseDone = true;
      this.finishProactiveCycleIfComplete();
    }
    this.poke();
  }

  // 【補足】Host（クライアント）で音声の再生が始まった。Proactive 応答の開始後であれば、その再生とみなす。
  notePlaybackStarted(): void {
    this.playbackInProgress = true;
    this.playbackCompletedAt = 0;
    if (this.proactiveCycle?.responseStarted) {
      this.proactiveCycle.playbackStarted = true;
    }
  }

  // 【補足】Host の再生が終わった。完了時刻を記録し、QUIET_GAP_MS 経過後にウィンドウを開く。
  notePlaybackCompleted(): void {
    this.playbackInProgress = false;
    this.playbackCompletedAt = this.now();
    if (this.proactiveCycle?.playbackStarted) {
      this.proactiveCycle.playbackDone = true;
      this.finishProactiveCycleIfComplete();
    }
    this.poke();
  }

  // 【補足】出力音声がクリアされた（キャンセル等）。静寂待ちせず即座にウィンドウ判定をやり直す。
  noteOutputCleared(): void {
    this.playbackInProgress = false;
    this.playbackCompletedAt = 0;
    this.poke();
  }

  /**
   * Release playback suppressed by an explicit user mute. A Proactive cycle
   * is completed only when the caller confirms that real response audio was
   * present; muting before any audio must not turn a silent response into a
   * successful delivery.
   *
   * 日本語
   * ユーザーの明示的なミュートで抑止された再生を解放する。Proactive サイクルを完了扱いにするのは、
   * 呼び出し側が「実際に応答音声が存在した」と確認した場合だけ。音声が出る前にミュートされた場合に、
   * 無音の応答を「配信成功」にしてはならないため。
   */
  noteOutputSuppressed(completeProactive = false): void {
    this.playbackInProgress = false;
    this.playbackCompletedAt = 0;
    if (completeProactive && this.proactiveCycle) {
      this.proactiveCycle.playbackDone = true;
      this.finishProactiveCycleIfComplete();
    }
    this.poke();
  }

  // -- queue --------------------------------------------------------------
  // -- キュー操作 --

  // 【補足】項目をキューに追加する。戻り値は「受け付けたか」（破棄済みなら false）。
  // 重複や間引きで実際には積まなかった場合も true を返す（呼び出し側から見て「処理済み」扱い）。
  // 1. 同じ controlId の control が既にキューにあれば何もしない（二重送信防止）
  // 2. 同じ requestId の permission が既にあれば何もしない
  // 3. progress は間引き期間内なら捨て、期間外なら同じキーの古い progress を置き換える
  enqueue(item: InjectorItem): boolean {
    if (this.disposed) return false;
    if (
      item.kind === 'control' &&
      item.controlId &&
      this.queue.some(
        (queued) =>
          queued.kind === 'control' && queued.controlId === item.controlId,
      )
    )
      return true;
    if (
      item.kind === 'permission' &&
      item.requestId !== undefined &&
      this.queue.some(
        (queued) =>
          queued.kind === 'permission' && queued.requestId === item.requestId,
      )
    ) {
      return true;
    }
    if (item.kind === 'progress') {
      // Throttle per job; jobless progress is keyed on its full context so
      // distinct notices (which may share a long common prefix) never
      // collide on one throttle window.
      //
      // 日本語
      // ジョブ単位で間引く。ジョブを持たない進捗はコンテキスト全文をキーにするので、
      // 長い共通の接頭辞を持つ別々の通知が同じ間引きウィンドウで衝突することはない。
      const key = progressKeyOf(item);
      const last = this.lastProgressAt.get(key) ?? 0;
      if (this.now() - last < this.progressThrottleMs) return true;
      this.lastProgressAt.set(key, this.now());
      // At most one queued progress item per key.
      // 同じキーの progress はキュー内に最大 1 件だけ残す。
      this.queue = this.queue.filter(
        (queued) =>
          !(queued.kind === 'progress' && progressKeyOf(queued) === key),
      );
    }
    this.queue.push(item);
    this.poke();
    return true;
  }

  /** Retract a queued permission ask that was resolved elsewhere. （別の場所（例: 画面上の操作）で解決済みになった、キュー内の権限確認を取り消す） */
  retractPermission(requestId: string): boolean {
    const before = this.queue.length;
    this.queue = this.queue.filter(
      (item) => !(item.kind === 'permission' && item.requestId === requestId),
    );
    return this.queue.length !== before;
  }

  /** Retract a Proactive event that has not been submitted to Realtime yet. （まだ Realtime へ送信していない Proactive イベントを取り消す） */
  retractProactive(deliveryId: string): boolean {
    const before = this.queue.length;
    this.queue = this.queue.filter(
      (item) => !(item.kind === 'proactive' && item.deliveryId === deliveryId),
    );
    return this.queue.length !== before;
  }

  /** Release an accepted Proactive cycle after cancellation or fatal failure. （キャンセルや致命的失敗の後、受け付け済みの Proactive サイクルを解放する） */
  abortProactive(deliveryId: string): boolean {
    if (this.proactiveCycle?.deliveryId !== deliveryId) return false;
    this.proactiveCycle = undefined;
    this.poke();
    return true;
  }

  /**
   * Atomically put an interrupted Proactive delivery back at the head of its
   * lane. Resetting the active cycle and prepending must be one operation;
   * otherwise aborting first could let the next queued delivery overtake it.
   *
   * 日本語
   * 中断された Proactive 配信を、アトミックに（一度の操作で）キューの先頭へ戻す。
   * 実行中サイクルのリセットと先頭への挿入は一体でなければならない。先に abortProactive() すると
   * poke() で次のキュー項目が送信され、順番を追い越されてしまうため。
   * 【補足】live-session.ts のバージイン等で Proactive 応答が中断されたときの再試行に使われる。
   */
  retryProactiveAtFront(item: InjectorItem): boolean {
    if (
      this.disposed ||
      item.kind !== 'proactive' ||
      !item.deliveryId ||
      this.proactiveCycle?.deliveryId !== item.deliveryId
    ) {
      return false;
    }
    this.proactiveCycle = undefined;
    this.queue = [
      item,
      ...this.queue.filter(
        (queued) =>
          queued.kind !== 'proactive' || queued.deliveryId !== item.deliveryId,
      ),
    ];
    this.poke();
    return true;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  // 【補足】通話終了時に呼ばれ、キューとタイマーを破棄する。以後 enqueue() は false を返す。
  dispose(): void {
    this.disposed = true;
    this.queue = [];
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  // -- delivery -----------------------------------------------------------
  // -- 配信処理を行う部分 --

  // 【補足】ウィンドウが閉じている時間を返す。戻り値の意味:
  //   -1 … 閉じている（時間では開かない。次の状態シグナルで再判定する）
  //    0 … 今すぐ送れる
  //   >0 … その ms 後に開く（再生完了後の静寂待ち）
  // proactive/control は単独で応答を起こす（またはデーモン受領が絡む）ため、ユーザー入力への応答や
  // こちらが依頼した応答の開始待ちの間も控える。

  private windowClosedForMs(): number {
    if (this.speechInProgress || this.responseInFlight || this.proactiveCycle) {
      return -1;
    }
    if (
      (this.queue[0]?.kind === 'proactive' ||
        this.queue[0]?.kind === 'control') &&
      (this.directResponsePending || this.responseRequestPending)
    ) {
      return -1;
    }
    if (this.playbackInProgress) return -1;
    if (this.playbackCompletedAt > 0) {
      const quietAt = this.playbackCompletedAt + this.quietGapMs;
      const wait = quietAt - this.now();
      return wait > 0 ? wait : 0;
    }
    return 0;
  }

  // 【補足】キューの処理を試みる中心メソッド。状態が変わるたびに呼ばれる。
  // - wait === 0: flushing フラグを立てて、ウィンドウが開いている限り flush() を繰り返す。
  //   flush() が先頭を消費できなかった（送信拒否で再キュー等）なら無限ループを避けるため break。
  // - wait > 0: 静寂待ちのタイマーを（既存のものを置き換えて）設定する。
  // timer.unref?.() は Node.js の機能で、このタイマーだけが残っていてもプロセス終了を妨げないようにする。
  private poke(): void {
    if (this.disposed || this.flushing || this.queue.length === 0) return;
    const wait = this.windowClosedForMs();
    if (wait < 0) return; // reopened by a state signal later （後で状態シグナルによって再び開かれる）
    if (wait === 0) {
      this.flushing = true;
      try {
        while (
          !this.disposed &&
          this.queue.length > 0 &&
          this.windowClosedForMs() === 0
        ) {
          const first = this.queue[0];
          this.flush();
          if (this.queue[0] === first) break;
        }
      } finally {
        this.flushing = false;
      }
      if (this.windowClosedForMs() > 0) this.poke();
      return;
    }
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.poke();
      },
      Math.max(wait, RECHECK_MIN_MS),
    );
    this.timer.unref?.();
  }

  // 【補足】キュー先頭から 1 バッチを送る。
  // 1. 先頭が proactive/control なら、それ 1 件だけを専用メソッドで送る。
  // 2. それ以外は、最初の proactive/control の手前までを 1 バッチにまとめる。
  // 3. コンテキストは改行で連結して 1 回の injectContext()、発話は空白で連結して 1 回の injectSpeech()。
  // 4. 両方とも拒否されたら、バッチをキュー先頭に戻して QUIET_GAP_MS 後に再試行する。
  private flush(): void {
    if (this.queue.length === 0) return;
    const firstIndependent = this.queue.findIndex(
      (item) => item.kind === 'proactive' || item.kind === 'control',
    );
    if (firstIndependent === 0) {
      if (this.queue[0]?.kind === 'control') this.flushControl();
      else this.flushProactive();
      return;
    }
    const batchEnd =
      firstIndependent < 0 ? this.queue.length : firstIndependent;
    const pending = this.queue.slice(0, batchEnd);
    // Permission asks first: the context join is size-capped, and a
    // truncated [PERMISSION] entry would lose the handle the model needs
    // for respond_permission.
    //
    // 日本語
    // 権限確認を先頭に並べる: 連結したコンテキストは文字数上限で切り詰められるため、
    // [PERMISSION] の項目が途中で切れると、モデルが respond_permission ツールに渡すハンドルが失われてしまう。
    const batch = [
      ...pending.filter((item) => item.kind === 'permission'),
      ...pending.filter((item) => item.kind !== 'permission'),
    ];
    this.queue = this.queue.slice(batchEnd);

    // One combined silent context injection for the whole batch.
    // バッチ全体をまとめて 1 回の無音コンテキスト注入にする。
    const context = batch
      .map((item) => item.context)
      .join('\n')
      .slice(0, MAX_CONTEXT_CHARS);
    const contextAccepted = this.sink.injectContext(context);

    // One combined spoken line for the speech-worthy items — whole lines
    // only, since the model is told to read the text verbatim.
    //
    // 日本語
    // 読み上げ対象の項目をまとめて 1 つの発話にする。モデルにはテキストをそのまま読むよう指示しているので、
    // 行単位でのみ連結する（行の途中で切らない）。
    // 【補足】ただし最初の 1 行だけで上限を超える場合は、上限で切って「…」を付ける。
    const spokenLines = batch
      .map((item) => item.spoken)
      .filter((line): line is string => typeof line === 'string' && !!line);
    let spoken = '';
    for (const line of spokenLines) {
      const candidate = spoken ? `${spoken} ${line}` : line;
      if (candidate.length > MAX_SPOKEN_CHARS && spoken) break;
      spoken =
        candidate.length > MAX_SPOKEN_CHARS
          ? `${candidate.slice(0, MAX_SPOKEN_CHARS)}…`
          : candidate;
    }
    let spokenAccepted = false;
    if (spoken) {
      spokenAccepted = this.sink.injectSpeech(spoken);
      // 【補足】発話依頼は Realtime 側で応答を起こすので、その応答が始まるまで proactive/control を待たせる。
      if (spokenAccepted) this.responseRequestPending = true;
    }

    if (!contextAccepted && !spokenAccepted) {
      // Transport refused (socket busy/closed): requeue and retry shortly.
      // 通信路が拒否した（ソケットが混雑中/切断）: キューに戻して少し後に再試行する。
      this.queue = [...batch, ...this.queue];
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.poke();
      }, this.quietGapMs);
      this.timer.unref?.();
      return;
    }
    for (const item of batch) {
      this.sink.onInjected?.(item, spokenLines.length > 0);
    }
    this.poke();
  }

  // 【補足】Proactive 項目を 1 件送る。送信前に proactiveCycle を作るのは、sink 呼び出し中に同期的に
  // noteResponseCreated() 等が呼ばれても状態を記録できるようにするため【推測】。
  // sink に injectProactive が無ければ通常の発話依頼で代用する。拒否されたらサイクルを捨てて再試行を予約。
  // 成功時は poke() を呼ばない: サイクルが閉じるまで（応答完了 + 再生完了）ウィンドウは閉じたままになる。
  private flushProactive(): void {
    const item = this.queue[0];
    if (!item || item.kind !== 'proactive') return;
    this.proactiveCycle = {
      ...(item.deliveryId ? { deliveryId: item.deliveryId } : {}),
      responseStarted: false,
      responseDone: false,
      playbackStarted: false,
      playbackDone: false,
    };
    const accepted = this.sink.injectProactive
      ? this.sink.injectProactive(item.context)
      : this.sink.injectSpeech(item.context);
    if (!accepted) {
      this.proactiveCycle = undefined;
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.poke();
      }, this.quietGapMs);
      this.timer.unref?.();
      return;
    }
    this.queue.shift();
    this.sink.onInjected?.(item, true);
  }

  // 【補足】control 項目（デーモン管理の受領付きテキスト）を 1 件、他と連結せずに送る。
  // 連結すると MAX_CONTEXT_CHARS で切れる恐れがあり、「全文を届けてから受領」という約束を守れないため。
  private flushControl(): void {
    const item = this.queue[0];
    if (!item || item.kind !== 'control') return;
    if (!this.sink.injectContext(item.context)) {
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.poke();
      }, this.quietGapMs);
      this.timer.unref?.();
      return;
    }
    this.queue.shift();
    this.sink.onInjected?.(item, false);
    this.poke();
  }

  // 【補足】応答完了と再生完了の両方がそろったら Proactive サイクルを閉じる（呼び出し元が続けて poke() する）。
  private finishProactiveCycleIfComplete(): void {
    const cycle = this.proactiveCycle;
    if (!cycle || !cycle.responseDone || !cycle.playbackDone) return;
    this.proactiveCycle = undefined;
  }
}
