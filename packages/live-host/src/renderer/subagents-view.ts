// 【補足】このファイルの役割: サブエージェント（Live のエージェントがバックグラウンドで起動した子タスク）の
// 状況を表示する小窓の UI（SubagentsView）。src/renderer/subagents-main.ts が生成し、メイン
// （src/main/subagents-windows.ts）から届く SubagentsWindowState を update() で描画する。表示モードは 3 段階:
// - 'summary': オーブ横に出る小さなピーク表示（実行中・完了件数、要対応マーク）。クリックで展開
// - 'list': 一覧（ページング付き）。各行から詳細表示や停止ができ、割り当て先不明の権限要求も表示
// - 'detail': 1 タスクの詳細（依頼内容・アクティビティ履歴・出力・権限要求への許可/拒否ボタン）
// 停止・権限応答・ページ切替は api.control()（'live:subagents:control'）でデーモンへ転送される。
// 素の DOM 操作で、行要素は Map でキー管理して差分更新する（全再生成しないのでスクロール位置やフォーカスが保たれる）。
import {
  displayLiveMessage,
  liveMessage,
  liveText,
  type LiveLanguage,
  type LiveMessageKey,
} from '@qwen-code/qwen-live/i18n';
import type {
  SubagentActivity,
  SubagentPermission,
  SubagentStatus,
  SubagentTask,
  SubagentsControlRequest,
} from '@qwen-code/qwen-live/subagents';
import type {
  SubagentsWindowApi,
  SubagentsWindowState,
} from '../shared/subagents-api.ts';
import { localizeUi, uiLabel, uiText } from './ui-text.ts';
import { applyTheme } from './theme.ts';

// 【補足】状態・イベント種別・通知状態 → 表示文言のメッセージキーの対応表。
// `as const satisfies Record<SubagentStatus, LiveMessageKey>` は、値をリテラル型のまま保ちつつ
// 「全ステータスのキーが揃っていて、値が有効なメッセージキーであること」をコンパイル時に検査する書き方
// （satisfies は型を変えずに適合性だけ確認する TS 4.9+ の演算子。Java には直接の対応物がない）。
const STATUS_KEYS = {
  queued: 'subagents.queued',
  starting: 'subagents.starting',
  running: 'subagents.running',
  monitoring: 'subagents.monitoring',
  waiting: 'subagents.waiting',
  delivering: 'subagents.delivering',
  completed: 'subagents.completed',
  failed: 'subagents.failed',
  cancelled: 'subagents.cancelled',
  interrupted: 'subagents.interrupted',
} as const satisfies Record<SubagentStatus, LiveMessageKey>;

const EVENT_KEYS = {
  status: 'subagents.eventStatus',
  message: 'subagents.eventMessage',
  plan: 'subagents.eventPlan',
  tool: 'subagents.eventTool',
  observation: 'subagents.eventObservation',
  notification: 'subagents.eventNotification',
} as const satisfies Record<SubagentActivity['kind'], LiveMessageKey>;

const NOTIFICATION_KEYS = {
  queued: 'subagents.notificationQueued',
  speaking: 'subagents.notificationSpeaking',
  delivered: 'subagents.notificationDelivered',
} as const satisfies Record<
  NonNullable<SubagentTask['notification']>,
  LiveMessageKey
>;

// 【補足】タグ名から正しい要素型を推論して生成するヘルパー（element('button', ...) の戻り値は HTMLButtonElement）。
// HTMLElementTagNameMap は DOM 型定義にある「タグ名 → 要素型」の対応表で、ジェネリクス K でそれを引いている。
function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function text(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function botIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('subagents-bot');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M9 3h3v3M5 8h14v12H5zM2 12v4m20-4v4M9 12v2m6-2v2M9 17h6',
  );
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

// 【補足】スクロールが末尾付近（8px 以内）か。末尾にいるときだけ新着で自動スクロール（追従）させるために使う。
function atBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.clientHeight - node.scrollTop <= 8;
}

// 【補足】エポックミリ秒を「月 日 時:分」形式に整形する。不正な値なら '—'。
function time(language: LiveLanguage, at: number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleString(language === 'en' ? 'en-US' : 'zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}

// 【補足】一覧の 1 行分の DOM 要素一式（タスク ID をキーに rows Map で保持し、再描画時に再利用する）。
type TaskRow = {
  element: HTMLLIElement;
  button: HTMLButtonElement;
  title: HTMLElement;
  status: HTMLElement;
  activity: HTMLElement;
  stop: HTMLButtonElement;
};

// 【補足】主なフィールド:
// - summary: 'summary' モードのピーク表示ボタン。panel: 'list' / 'detail' モードのパネル
// - rows / permissionRows / eventRows: 一覧行・権限要求行・アクティビティ行の DOM キャッシュ（差分更新用）
// - detailId: 現在詳細表示中のタスク ID（タスクが変わったらスクロールを先頭に戻す判定に使う）
// - hovered / focused / keyboardMode: ホバー・フォーカス状態。メインへ伝えて窓の自動クローズを抑止する
// - pending / actionGeneration: 操作実行中フラグと世代番号（古い操作結果を反映しない）
// - errorMessage / feedbackKey / feedbackTaskId: エラー表示と操作結果フィードバック（停止中→停止済み等）
// - previousOffsets: ページング用。「次へ」で進んだ offset → 直前の offset の対応を覚えて「前へ」で正確に戻る
export class SubagentsView {
  private readonly summary = element('button', 'subagents-summary');
  private readonly panel = element('section', 'subagents-panel');
  private readonly heading = element('strong', 'subagents-heading');
  private readonly close = element('button', 'subagents-close');
  private readonly back = element('button', 'subagents-back');
  private readonly notice = element('p', 'subagents-notice');
  private readonly counts = element('div', 'subagents-counts');
  private readonly summaryCounts = element('span', 'subagents-counts');
  private readonly summaryWaiting = element(
    'span',
    'subagents-summary-waiting',
  );
  private readonly summaryError = element('span', 'subagents-summary-error');
  private readonly list = element('ol', 'subagents-list');
  private readonly empty = element('p', 'subagents-empty');
  private readonly omitted = element('p', 'subagents-retention');
  private readonly otherCounts = element('p', 'subagents-other-counts');
  private readonly error = element('p', 'subagents-error');
  private readonly feedback = element('p', 'subagents-feedback');
  private readonly pagination = element('nav', 'subagents-pagination');
  private readonly previous = element('button', 'subagents-page-button');
  private readonly next = element('button', 'subagents-page-button');
  private readonly retry = element('button', 'subagents-page-button');
  private readonly pageLabel = element('span', 'subagents-page-label');
  private readonly stop = element('button', 'subagents-stop');
  private readonly stopReason = element('p', 'subagents-stop-reason');
  private readonly permissions = element('section', 'subagent-permissions');
  private readonly unassigned = element('li', 'subagent-unassigned');
  private readonly permissionRows = new Map<
    string,
    {
      element: HTMLElement;
      title: HTMLElement;
      origin: HTMLElement;
      unavailable: HTMLElement;
      choices: HTMLElement;
      buttons: Map<string, HTMLButtonElement>;
    }
  >();
  private readonly detail = element('div', 'subagent-detail-body');
  private readonly title = element('h1', 'subagent-title');
  private readonly status = element('span', 'subagent-status');
  private readonly updated = element('p', 'subagent-updated');
  private readonly metadata = element('p', 'subagent-metadata');
  private readonly activity = element('p', 'subagent-latest');
  private readonly notifications = element('p', 'subagent-notifications');
  private readonly request = element('pre', 'subagent-request');
  private readonly events = element('ol', 'subagent-events');
  private readonly noEvents = element('p', 'subagent-no-events');
  private readonly outputHeading = element('h2', 'subagent-section-title');
  private readonly output = element('pre', 'subagent-output');
  private readonly truncated = element('p', 'subagent-truncated');
  private readonly rows = new Map<string, TaskRow>();
  private readonly eventRows = new Map<
    string,
    { element: HTMLLIElement; label: HTMLElement; message: HTMLElement }
  >();
  private state?: SubagentsWindowState;
  private detailId?: string;
  private disposed = false;
  private hovered = false;
  private focused = false;
  private keyboardMode = false;
  private pending = false;
  private actionGeneration = 0;
  private errorMessage = '';
  private feedbackKey?: LiveMessageKey;
  private feedbackTaskId?: string;
  private readonly previousOffsets = new Map<number, number>();
  // 【補足】Tab でキーボードモードに入り、Esc で窓を閉じる。ポインター操作や窓のフォーカス喪失でモード解除。
  private readonly keydown = (event: KeyboardEvent) => {
    if (event.key === 'Tab') {
      this.keyboardMode = true;
      this.syncHover();
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    this.dismiss();
  };
  private readonly blur = () => {
    this.keyboardMode = false;
    this.focused = false;
    this.syncHover();
  };
  private readonly pointerdown = () => {
    this.keyboardMode = false;
    this.syncHover();
  };

  constructor(
    private readonly app: HTMLElement,
    private readonly api: SubagentsWindowApi,
  ) {
    // 【補足】コンストラクタでは全モード分の DOM を一度に組み立て、表示切替は update() の hidden 制御で行う。
    // 件数表示は data-count 属性で印を付けておき、update() でまとめて値を書き込む。
    app.classList.add('subagents-app');
    this.summary.type = this.close.type = 'button';
    const summaryTitle = uiText(element('strong', ''), 'subagents.title');
    const summaryHeader = element('span', 'subagents-summary-heading');
    this.summaryWaiting.textContent = '!';
    this.summaryWaiting.setAttribute('aria-hidden', 'true');
    summaryHeader.append(summaryTitle, this.summaryWaiting);
    const summaryMain = element('span', 'subagents-summary-main');
    summaryMain.append(summaryHeader, this.summaryCounts, this.summaryError);
    this.summary.append(botIcon(), summaryMain);
    this.summary.addEventListener(
      'click',
      () => void this.run(() => this.api.expand()),
    );
    for (const key of ['running', 'completed', 'needsAttention'] as const) {
      const count = element('span', `subagents-count ${key}`);
      const value = element('b', 'subagents-count-value');
      value.dataset.count = key;
      count.append(value, uiText(element('span', ''), `subagents.${key}`));
      this.counts.append(count);
    }
    for (const key of ['running', 'completed'] as const) {
      const count = element('span', `subagents-count ${key}`);
      const symbol = element('span', `subagents-count-symbol ${key}`);
      symbol.textContent = key === 'running' ? '●' : '✓';
      symbol.setAttribute('aria-hidden', 'true');
      const value = element('b', 'subagents-count-value');
      value.dataset.count = key;
      count.append(symbol, value);
      this.summaryCounts.append(count);
    }
    uiText(this.close, 'ui.close');
    this.back.type = 'button';
    uiText(this.back, 'subagents.back');
    this.back.addEventListener(
      'click',
      () => void this.run(() => this.api.back(), false),
    );
    this.close.addEventListener('click', () => this.dismiss());
    const header = element('header', 'subagents-header');
    header.append(this.back, this.heading, this.close);
    this.notice.setAttribute('role', 'status');
    this.error.setAttribute('role', 'alert');
    this.feedback.setAttribute('role', 'status');
    for (const [button, key] of [
      [this.previous, 'subagents.previous'],
      [this.next, 'subagents.next'],
      [this.retry, 'subagents.retry'],
    ] as const) {
      button.type = 'button';
      uiText(button, key);
    }
    this.previous.addEventListener('click', () => this.changePage(-1));
    this.next.addEventListener('click', () => this.changePage(1));
    this.retry.addEventListener('click', () => this.changePage(0));
    this.pagination.append(
      this.previous,
      this.pageLabel,
      this.next,
      this.retry,
    );
    this.events.tabIndex = this.output.tabIndex = this.list.tabIndex = 0;
    uiLabel(this.events, 'subagents.activity');
    uiLabel(this.output, 'subagents.output');
    uiLabel(this.list, 'subagents.title');
    const identity = element('section', 'subagent-identity');
    identity.append(
      this.title,
      this.status,
      this.stop,
      this.stopReason,
      this.updated,
      this.metadata,
      this.activity,
      this.notifications,
    );
    const requestSection = element('section', 'subagent-section');
    requestSection.append(
      uiText(element('h2', 'subagent-section-title'), 'subagents.request'),
      this.request,
    );
    const activitySection = element('section', 'subagent-section');
    activitySection.append(
      uiText(element('h2', 'subagent-section-title'), 'subagents.activity'),
      this.noEvents,
      this.events,
    );
    const outputSection = element('section', 'subagent-section');
    outputSection.append(this.outputHeading, this.output, this.truncated);
    this.detail.append(
      identity,
      this.permissions,
      requestSection,
      activitySection,
      outputSection,
    );
    const footer = uiText(
      element('p', 'subagents-footer'),
      'subagents.history',
    );
    this.panel.append(
      header,
      this.notice,
      this.counts,
      this.otherCounts,
      this.empty,
      this.list,
      this.detail,
      this.omitted,
      this.pagination,
      this.feedback,
      this.error,
      footer,
    );
    this.summary.hidden = this.panel.hidden = true;
    app.append(this.summary, this.panel);
    // 【補足】窓へのホバーやフォーカスの出入りを追跡し、syncHover() でメインへ伝える
    // （ホバー中・キーボード操作中は窓を閉じないようにするため）。
    app.addEventListener('pointerenter', () => {
      this.hovered = true;
      this.syncHover();
    });
    app.addEventListener('pointerleave', () => {
      this.hovered = false;
      this.syncHover();
    });
    app.addEventListener('focusin', () => {
      this.focused = true;
      this.syncHover();
    });
    app.addEventListener('focusout', (event) => {
      this.focused =
        event.relatedTarget instanceof app.ownerDocument.defaultView!.Node &&
        app.contains(event.relatedTarget);
      this.syncHover();
    });
    app.ownerDocument.addEventListener('keydown', this.keydown);
    app.ownerDocument.addEventListener('pointerdown', this.pointerdown, true);
    app.ownerDocument.defaultView?.addEventListener('blur', this.blur);
  }

  // 【補足】メインから届いた状態を描画する。主な処理:
  // 1. instanceId（デーモン/接続のインスタンス）が変わったら、操作状態と行キャッシュをすべて破棄する
  // 2. 選択タスクやモードが変わったらフィードバック・エラーを消す。'summary' に戻ったらページ履歴を消す
  // 3. offset が増えた（次ページへ進んだ）なら、戻り先として直前の offset を記録する
  // 4. 停止操作のフィードバック（停止中）を、タスクの最新ステータスに応じて「停止済み」「既に終了」等に更新する
  // 5. 言語・モード別の表示切替、件数（要対応には割り当て先不明の権限要求数も加算）、ページング、一覧/詳細の描画
  // 6. summary → list へ展開した直後で summary にフォーカスがあった場合は、閉じるボタンへフォーカスを移す
  update(state: SubagentsWindowState): void {
    if (this.disposed) return;
    applyTheme(this.app.ownerDocument, state.resolvedTheme);
    const priorMode = this.state?.mode;
    if (this.state?.instanceId !== state.instanceId) {
      this.previousOffsets.clear();
      this.actionGeneration++;
      this.pending = false;
      this.errorMessage = '';
      this.feedbackKey = undefined;
      for (const row of this.rows.values()) row.element.remove();
      this.rows.clear();
      for (const row of this.permissionRows.values()) row.element.remove();
      this.permissionRows.clear();
    }
    if (
      this.state?.selectedId !== state.selectedId ||
      priorMode !== state.mode
    ) {
      this.feedbackKey = undefined;
      this.errorMessage = '';
    }
    if (priorMode !== state.mode) this.focused = false;
    if (state.mode === 'summary') this.previousOffsets.clear();
    const previousOffset = this.state?.page?.offset;
    if (
      previousOffset !== undefined &&
      state.page &&
      state.page.offset > previousOffset
    )
      this.previousOffsets.set(state.page.offset, previousOffset);
    this.state = state;
    if (
      this.feedbackKey === 'subagents.outcome.stopping' &&
      this.feedbackTaskId
    ) {
      const task =
        state.page?.selected?.id === this.feedbackTaskId
          ? state.page.selected
          : (state.page?.snapshot ?? state.snapshot)?.tasks.find(
              (item) => item.id === this.feedbackTaskId,
            );
      if (task?.status === 'cancelled')
        this.feedbackKey = 'subagents.outcome.stopped';
      else if (task?.status === 'completed' || task?.status === 'failed')
        this.feedbackKey = 'subagents.outcome.already_ended';
      else if (task?.status === 'interrupted') {
        this.feedbackKey = undefined;
        this.errorMessage = liveMessage('subagents.error.action_failed');
      }
    }
    const language = state.language;
    this.app.dataset.mode = state.mode;
    this.app.ownerDocument.documentElement.lang = language;
    this.app.ownerDocument.title = liveText(language, 'subagents.title');
    localizeUi(this.app, language);
    const summary = state.mode === 'summary';
    const detail = state.mode === 'detail';
    this.back.hidden = !detail;
    this.summary.hidden = !summary;
    this.panel.hidden = summary;
    this.counts.hidden = detail;
    this.summary.disabled = this.pending || !state.connected || !state.snapshot;
    text(
      this.heading,
      liveText(language, detail ? 'subagents.details' : 'subagents.title'),
    );
    for (const node of this.app.querySelectorAll<HTMLElement>('[data-count]')) {
      const key = node.dataset.count as
        | 'running'
        | 'completed'
        | 'needsAttention';
      const value =
        (state.snapshot?.counts[key] ?? 0) +
        (key === 'needsAttention'
          ? (state.snapshot?.pendingUnassignedPermissions ?? 0)
          : 0);
      // 【補足】ピーク表示（compact）は幅が狭いので 1000 以上を '999+' に丸め、正確な値はツールチップに出す。
      const compact = this.summaryCounts.contains(node);
      text(node, compact && value >= 1_000 ? '999+' : String(value));
      node.title = compact
        ? `${liveText(language, `subagents.${key}`)}: ${value}`
        : String(value);
      if (compact && node.parentElement) {
        node.parentElement.title = node.title;
      }
    }
    this.notice.hidden = state.connected;
    text(this.notice, liveText(language, 'subagents.disconnected'));
    const counts = state.snapshot?.counts;
    const waiting =
      (counts?.needsAttention ?? 0) +
      (state.snapshot?.pendingUnassignedPermissions ?? 0);
    const summaryLabel = liveText(language, 'subagents.summaryLabel', {
      running: counts?.running ?? 0,
      completed: counts?.completed ?? 0,
      waiting,
    });
    this.summary.setAttribute('aria-label', summaryLabel);
    this.summary.title = state.connected
      ? summaryLabel
      : `${summaryLabel} ${liveText(language, 'subagents.disconnected')}`;
    this.summaryWaiting.hidden = waiting === 0;
    this.summaryWaiting.title = liveText(language, 'subagents.summaryWaiting', {
      count: waiting,
    });
    this.summary.classList.toggle(
      'running-active',
      summary && state.connected && (counts?.running ?? 0) > 0,
    );
    this.otherCounts.hidden =
      detail ||
      !counts ||
      !(counts.failed || counts.cancelled || counts.interrupted);
    if (counts)
      text(
        this.otherCounts,
        liveText(language, 'subagents.otherCounts', counts),
      );
    this.omitted.hidden = Boolean(state.page) || !state.snapshot?.omitted;
    text(
      this.omitted,
      liveText(language, 'subagents.omitted', {
        count: state.snapshot?.omitted ?? 0,
      }),
    );
    this.list.hidden = detail;
    this.detail.hidden = !detail;
    const page = state.page;
    this.pagination.hidden = summary || detail || !state.controlsAvailable;
    this.previous.disabled =
      this.pending ||
      Boolean(state.loading) ||
      !state.connected ||
      !page?.offset;
    this.next.disabled =
      this.pending ||
      Boolean(state.loading) ||
      !state.connected ||
      !page ||
      page.offset + page.snapshot.tasks.length >= page.total;
    this.retry.hidden = !state.pageError;
    this.retry.disabled =
      this.pending || Boolean(state.loading) || !state.connected;
    text(
      this.pageLabel,
      state.loading && !page
        ? liveText(language, 'subagents.loading')
        : liveText(language, 'subagents.page', {
            start: page?.snapshot.tasks.length ? page.offset + 1 : 0,
            end: page ? page.offset + page.snapshot.tasks.length : 0,
            total: page?.total ?? 0,
          }),
    );
    if (detail) this.renderDetail(state);
    else {
      this.renderList(state);
      this.empty.hidden = Boolean(
        (page?.snapshot ?? state.snapshot)?.tasks.length ||
          page?.unassignedPermissions?.length,
      );
      text(
        this.empty,
        liveText(
          language,
          !state.snapshot
            ? 'subagents.unavailable'
            : state.snapshot.omitted
              ? 'subagents.noRetained'
              : 'subagents.empty',
        ),
      );
    }
    this.feedback.hidden = !this.feedbackKey;
    text(
      this.feedback,
      this.feedbackKey ? liveText(language, this.feedbackKey) : '',
    );
    this.renderError();
    if (
      priorMode === 'summary' &&
      state.mode === 'list' &&
      this.app.ownerDocument.activeElement === this.summary
    )
      this.close.focus();
  }

  // 【補足】初期状態の取得に失敗したとき（subagents-main.ts から）に、未接続の一覧表示＋読み込み失敗エラーを出す。
  showLoadFailure(): void {
    if (this.disposed) return;
    this.update({ language: 'en', connected: false, mode: 'list' });
    this.errorMessage = liveText('en', 'subagents.loadFailed');
    this.renderError();
  }

  dispose(): void {
    this.disposed = true;
    this.actionGeneration++;
    this.api.setHover(false);
    this.api.setKeyboardHeld?.(false);
    this.app.ownerDocument.removeEventListener('keydown', this.keydown);
    this.app.ownerDocument.removeEventListener(
      'pointerdown',
      this.pointerdown,
      true,
    );
    this.app.ownerDocument.defaultView?.removeEventListener('blur', this.blur);
  }

  // 【補足】一覧の差分描画: 現ページに無くなったタスクの行を削除し、新規タスクは行を作って追加、既存行は内容だけ更新する。
  // 割り当て先不明（どのタスクにも紐づかない）権限要求がある場合は、専用の行を一覧の先頭に置く。
  private renderList(state: SubagentsWindowState): void {
    const tasks = (state.page?.snapshot ?? state.snapshot)?.tasks ?? [];
    const ids = new Set(tasks.map((task) => task.id));
    for (const [id, row] of this.rows) {
      if (ids.has(id)) continue;
      row.element.remove();
      this.rows.delete(id);
    }
    for (const task of tasks) {
      let row = this.rows.get(task.id);
      if (!row) {
        row = {
          element: element('li', 'subagent-row'),
          button: element('button', 'subagent-task'),
          title: element('strong', 'subagent-task-title'),
          status: element('span', 'subagent-status'),
          activity: element('span', 'subagent-task-activity'),
          stop: element('button', 'subagents-stop'),
        };
        row.button.type = 'button';
        row.button.dataset.taskId = task.id;
        const id = task.id;
        row.button.addEventListener(
          'click',
          () => void this.run(() => this.api.openDetail(id)),
        );
        row.button.append(row.title, row.status, row.activity);
        row.element.append(row.button, row.stop);
        this.list.append(row.element);
        this.rows.set(task.id, row);
      }
      text(row.title, task.title);
      text(row.status, liveText(state.language, STATUS_KEYS[task.status]));
      row.status.dataset.status = task.status;
      text(
        row.activity,
        displayLiveMessage(state.language, task.activity) ||
          liveText(state.language, 'subagents.noActivity'),
      );
      row.button.disabled = !state.connected;
      this.renderStop(row.stop, task, state);
      row.button.setAttribute(
        'aria-label',
        liveText(state.language, 'subagents.openTask', { title: task.title }),
      );
    }
    const permissions = state.page?.unassignedPermissions ?? [];
    this.renderPermissions(
      this.unassigned,
      permissions,
      state,
      'subagents.unassignedPermissions',
      state.page?.unassignedPermissionsOmitted,
    );
    if (permissions.length) {
      if (this.list.firstElementChild !== this.unassigned)
        this.list.prepend(this.unassigned);
    } else this.unassigned.remove();
  }

  // 【補足】詳細表示。選択タスクはページの selected（詳細データ付き）を優先し、無ければ一覧のスナップショットから探す。
  // スクロール制御: 表示タスクが変わったら先頭へ。同じタスクの更新なら、末尾を見ていた領域（本文・イベント・出力）
  // だけ末尾へ追従させる（ユーザーが過去部分を読んでいる最中に勝手にスクロールしない）。
  private renderDetail(state: SubagentsWindowState): void {
    const selected = state.page?.selected;
    const task =
      selected && selected.id === state.selectedId
        ? selected
        : (state.page?.snapshot ?? state.snapshot)?.tasks.find(
            (item) => item.id === state.selectedId,
          );
    this.empty.hidden = Boolean(task);
    this.detail.hidden = !task;
    text(this.empty, liveText(state.language, 'subagents.missing'));
    if (!task) {
      this.detailId = undefined;
      return;
    }
    const changedTask = this.detailId !== task.id;
    const followBody = !changedTask && atBottom(this.detail);
    const followEvents = changedTask || atBottom(this.events);
    const followOutput = changedTask || atBottom(this.output);
    this.detailId = task.id;
    if (changedTask) {
      this.events.replaceChildren();
      this.eventRows.clear();
    }
    const language = state.language;
    text(this.title, task.title);
    text(this.status, liveText(language, STATUS_KEYS[task.status]));
    this.status.dataset.status = task.status;
    this.renderStop(this.stop, task, state);
    const reason =
      task.stopReason === 'untracked'
        ? 'subagents.stopUntracked'
        : task.stopReason === 'unsupported'
          ? 'subagents.stopUnsupported'
          : undefined;
    this.stopReason.hidden = !state.controlsAvailable || !reason;
    text(this.stopReason, reason ? liveText(language, reason) : '');
    this.renderPermissions(
      this.permissions,
      task.permissions ?? [],
      state,
      'subagents.permissions',
      task.permissionsOmitted,
    );
    text(
      this.updated,
      liveText(language, 'subagents.updated', {
        time: time(language, task.updatedAt),
      }),
    );
    text(
      this.metadata,
      [
        liveText(language, `subagents.${task.kind}`),
        task.backend &&
          `${liveText(language, 'subagents.backend')}: ${task.backend}`,
        task.source &&
          `${liveText(language, 'subagents.source')}: ${task.source}`,
      ]
        .filter(Boolean)
        .join(' · '),
    );
    text(this.activity, displayLiveMessage(language, task.activity));
    this.activity.hidden = !task.activity;
    text(this.request, task.request);
    text(
      this.outputHeading,
      liveText(
        language,
        task.status === 'completed' ? 'subagents.result' : 'subagents.output',
      ),
    );
    text(this.output, task.output || liveText(language, 'subagents.noOutput'));
    this.truncated.hidden = !task.outputTruncated;
    text(this.truncated, liveText(language, 'subagents.truncated'));
    this.renderNotifications(task, language);
    this.renderEvents(task.events, language);
    if (changedTask) this.detail.scrollTop = 0;
    else if (followBody) this.detail.scrollTop = this.detail.scrollHeight;
    if (followEvents) this.events.scrollTop = this.events.scrollHeight;
    if (followOutput) this.output.scrollTop = this.output.scrollHeight;
  }

  // 【補足】停止ボタンの表示。操作機能が使えない、または停止不可（かつ停止中でもない）タスクでは隠す。
  // onclick への代入（addEventListener ではなく）にしているのは、再描画のたびにハンドラーを上書きして
  // 最新の task / state を捕捉させ、リスナーが重複登録されないようにするため。
  private renderStop(
    button: HTMLButtonElement,
    task: SubagentTask,
    state: SubagentsWindowState,
  ): void {
    const stopping = task.stopReason === 'stopping';
    button.type = 'button';
    button.hidden = !state.controlsAvailable || (!task.canStop && !stopping);
    button.disabled = this.pending || !state.connected || !task.canStop;
    text(
      button,
      liveText(
        state.language,
        stopping ? 'subagents.stopping' : 'subagents.stop',
      ),
    );
    button.setAttribute(
      'aria-label',
      liveText(state.language, 'subagents.stopTask', { title: task.title }),
    );
    button.onclick = () =>
      this.control({ action: 'stop', taskId: task.id }, state.instanceId);
  }

  // 【補足】権限要求（サブエージェントがツール実行などの許可を求めているもの）の描画。requestHandle をキーに行を管理し、
  // 選択肢（許可/拒否 × 1 回のみ/常に）ごとにボタンを作る。押すと control({action:'permission', ...}) で応答を送る。
  // 選択肢が無い、またはタイトルが切り詰められている（内容を全部確認できない）要求は、ボタンの代わりに説明文を出す。
  // 表示しきれなかった件数（omitted）があれば「ほか N 件」を表示する。
  private renderPermissions(
    container: HTMLElement,
    permissions: SubagentPermission[],
    state: SubagentsWindowState,
    heading: LiveMessageKey,
    omitted = 0,
  ): void {
    container.hidden = !permissions.length;
    let title = container.querySelector<HTMLElement>('h2');
    if (!title) {
      title = element('h2', 'subagent-section-title');
      container.append(title);
    }
    text(title, liveText(state.language, heading));
    const ids = new Set(
      permissions.map((permission) => permission.requestHandle),
    );
    for (const [id, row] of this.permissionRows) {
      if (row.element.parentElement === container && !ids.has(id)) {
        row.element.remove();
        this.permissionRows.delete(id);
      }
    }
    for (const permission of permissions) {
      let row = this.permissionRows.get(permission.requestHandle);
      if (!row) {
        row = {
          element: element('section', 'subagent-permission'),
          title: element('p', 'subagent-permission-title'),
          origin: element('p', 'subagent-permission-origin'),
          unavailable: element('p', 'subagents-stop-reason'),
          choices: element('div', 'subagent-permission-choices'),
          buttons: new Map(),
        };
        row.element.append(row.origin, row.title, row.choices, row.unavailable);
        this.permissionRows.set(permission.requestHandle, row);
      }
      if (row.element.parentElement !== container)
        container.append(row.element);
      text(row.title, permission.title);
      text(
        row.origin,
        [permission.backend, permission.sessionId].filter(Boolean).join(' · '),
      );
      row.origin.hidden = !row.origin.textContent;
      row.unavailable.hidden =
        permission.choices.length > 0 && !permission.titleTruncated;
      text(
        row.unavailable,
        liveText(
          state.language,
          permission.titleTruncated
            ? 'subagents.permissionTruncated'
            : 'subagents.permissionNoChoice',
        ),
      );
      const choiceIds = new Set<string>();
      for (const choice of permission.choices) {
        const key = `${choice.decision}:${choice.scope ?? ''}`;
        choiceIds.add(key);
        let button = row.buttons.get(key);
        if (!button) {
          button = element('button', 'subagent-permission-choice');
          button.type = 'button';
          row.choices.append(button);
          row.buttons.set(key, button);
        }
        const label =
          choice.decision === 'allow'
            ? choice.scope === 'once'
              ? 'subagents.allowOnce'
              : choice.scope === 'always'
                ? 'subagents.allowAlways'
                : 'subagents.allow'
            : choice.scope === 'once'
              ? 'subagents.denyOnce'
              : choice.scope === 'always'
                ? 'subagents.denyAlways'
                : 'subagents.deny';
        text(button, liveText(state.language, label));
        button.title = liveText(state.language, 'subagents.permissionScope');
        button.disabled =
          this.pending || !state.connected || !state.controlsAvailable;
        button.dataset.decision = choice.decision;
        button.onclick = () =>
          this.control(
            {
              action: 'permission',
              requestHandle: permission.requestHandle,
              decision: choice.decision,
            },
            state.instanceId,
          );
      }
      for (const [key, button] of row.buttons)
        if (!choiceIds.has(key)) {
          button.remove();
          row.buttons.delete(key);
        }
    }
    let more = container.querySelector<HTMLElement>(
      '.subagents-more-permissions',
    );
    if (!more) {
      more = element('p', 'subagents-more-permissions');
      container.append(more);
    }
    more.hidden = omitted === 0;
    text(
      more,
      liveText(state.language, 'subagents.morePermissions', { count: omitted }),
    );
  }

  // 【補足】ページ移動（-1: 前へ、1: 次へ、0: 再試行＝同じページを再取得）。前へは記録済みの直前 offset を使い、
  // 記録が無ければ 32 件戻る（【推測】packages/qwen-live/src/subagents/types.ts の MAX_SUBAGENT_TASKS = 32、
  // つまり 1 ページの最大件数に合わせた値）。要求は control({action:'list', offset}) で送る。
  private changePage(direction: -1 | 0 | 1): void {
    const page = this.state?.page;
    const offset =
      direction > 0
        ? (page?.offset ?? 0) + (page?.snapshot.tasks.length ?? 0)
        : direction < 0
          ? (this.previousOffsets.get(page?.offset ?? 0) ??
            Math.max(0, (page?.offset ?? 0) - 32))
          : (page?.offset ?? 0);
    this.control({ action: 'list', offset }, this.state?.instanceId);
  }

  // 【補足】デーモンへの制御要求の送信。結果がエラーならエラーコードに対応する文言を、outcome（停止中など）なら
  // フィードバックを表示する。待っている間に破棄・別操作・インスタンス変更があれば結果は捨てる。
  // `subagents.error.${result.code}` はテンプレートリテラル型として LiveMessageKey に適合する必要がある。
  private control(request: SubagentsControlRequest, instanceId?: string): void {
    if (!instanceId || !this.state?.controlsAvailable) return;
    void this.run(async () => {
      const generation = this.actionGeneration;
      const result = await this.api.control(instanceId, request);
      if (
        this.disposed ||
        generation !== this.actionGeneration ||
        this.state?.instanceId !== instanceId
      )
        return;
      if (result.type === 'error')
        this.errorMessage = liveMessage(`subagents.error.${result.code}`);
      else if (result.type === 'outcome') {
        this.feedbackTaskId = result.taskId;
        this.feedbackKey = `subagents.outcome.${result.outcome}`;
      }
    });
  }

  // 【補足】監視型タスクのトリガー回数・未送信通知数・通知状態・残り時間を「 · 」区切りで 1 行に表示する。
  private renderNotifications(
    task: SubagentTask,
    language: LiveLanguage,
  ): void {
    const parts: string[] = [];
    if (task.triggerCount !== undefined)
      parts.push(
        liveText(language, 'subagents.triggers', { count: task.triggerCount }),
      );
    if (task.pendingNotifications !== undefined)
      parts.push(
        liveText(language, 'subagents.pendingNotifications', {
          count: task.pendingNotifications,
        }),
      );
    if (task.notification)
      parts.push(liveText(language, NOTIFICATION_KEYS[task.notification]));
    if (task.remainingSec !== undefined)
      parts.push(
        liveText(language, 'subagents.remaining', {
          seconds: Math.ceil(task.remainingSec),
        }),
      );
    text(this.notifications, parts.join(' · '));
    this.notifications.hidden = parts.length === 0;
  }

  // 【補足】アクティビティ履歴の差分描画。イベントに ID が無いため、内容の JSON 文字列をキーにし、
  // 同一内容のイベントが複数あれば末尾に ':' を足して一意化する。既存行は再利用し、消えたイベントの行は削除する。
  private renderEvents(
    events: SubagentActivity[],
    language: LiveLanguage,
  ): void {
    this.noEvents.hidden = events.length > 0;
    text(this.noEvents, liveText(language, 'subagents.noActivity'));
    const keys = new Set<string>();
    for (const event of events) {
      let key = JSON.stringify(event);
      while (keys.has(key)) key += ':';
      keys.add(key);
      let row = this.eventRows.get(key);
      if (!row) {
        row = {
          element: element('li', 'subagent-event'),
          label: element('span', 'subagent-event-label'),
          message: element('p', 'subagent-event-message'),
        };
        row.element.append(row.label, row.message);
        this.events.append(row.element);
        this.eventRows.set(key, row);
      }
      text(
        row.label,
        `${liveText(language, EVENT_KEYS[event.kind])} · ${time(language, event.at)}`,
      );
      text(row.message, displayLiveMessage(language, event.text));
    }
    for (const [key, row] of this.eventRows) {
      if (keys.has(key)) continue;
      row.element.remove();
      this.eventRows.delete(key);
    }
  }

  // 【補足】ホバー状態とキーボード保持状態をメイン（'live:subagents:hover' / 'live:subagents:keyboard'）へ送る。
  private syncHover(): void {
    if (!this.disposed) {
      this.api.setHover(this.hovered);
      this.api.setKeyboardHeld?.(this.keyboardMode && this.focused);
    }
  }

  // 【補足】窓を閉じる（Esc・閉じるボタン）。進行中の操作を無効化し、ホバー解除を伝えてから close を送る。
  private dismiss(): void {
    this.actionGeneration++;
    this.pending = false;
    this.hovered = this.focused = false;
    this.keyboardMode = false;
    this.api.setKeyboardHeld?.(false);
    this.api.setHover(false);
    this.api.close();
  }

  // 【補足】UI 操作の共通ラッパー。多重実行を防ぎ（pending）、世代番号で古い結果を捨て、例外はエラー表示にする。
  // requiresConnection=false は「戻る」のように未接続でも許可したい操作用。
  private async run(
    action: () => Promise<void>,
    requiresConnection = true,
  ): Promise<void> {
    if (
      this.pending ||
      this.disposed ||
      !this.state ||
      (requiresConnection && !this.state.connected)
    )
      return;
    this.pending = true;
    this.errorMessage = '';
    this.feedbackKey = undefined;
    const generation = ++this.actionGeneration;
    this.summary.disabled = true;
    this.renderError();
    this.update(this.state);
    try {
      await action();
    } catch (error) {
      if (!this.disposed && generation === this.actionGeneration)
        this.errorMessage =
          error instanceof Error
            ? error.message
            : liveText(this.state.language, 'subagents.openFailed');
    } finally {
      if (
        !this.disposed &&
        generation === this.actionGeneration &&
        this.state
      ) {
        this.pending = false;
        this.update(this.state);
      }
    }
  }

  // 【補足】エラー表示。操作エラーを優先し、無ければページ取得エラーを表示する。ピーク表示ではエラー中は件数の代わりにエラーを出す。
  private renderError(): void {
    const error =
      this.errorMessage ||
      (this.state?.pageError
        ? liveMessage(`subagents.error.${this.state.pageError}`)
        : '');
    this.error.hidden = !error;
    const message = displayLiveMessage(this.state?.language ?? 'en', error);
    text(this.error, message);
    this.summaryError.hidden = !message;
    this.summaryCounts.hidden = Boolean(message);
    text(this.summaryError, message);
    this.summaryError.title = message;
  }
}
