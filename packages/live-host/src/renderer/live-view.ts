// 【補足】このファイルの役割: メインオーバーレイの UI 全体を描画する LiveView クラス（フレームワーク不使用、素の DOM 操作）。
// src/renderer/main.ts が生成し、メインプロセスから届く HostPublicState を update() で反映する。主な構成:
// - セットアップパネル（setup）: 接続待ち・権限未許可などで通話できないときに表示（映像ソース選択と権限許可ボタン）
// - 音声サーフェス（surface）: 通話用のオーブ（ドラッグ可・ホバーでツールバー表示）、ステータス、字幕、カメラプレビュー
// - 設定パネル（src/renderer/settings-panel.ts の SettingsPanel）
// ボタン操作は window.qwenLiveHost（LiveHostApi、src/preload/index.ts）経由で IPC としてメインへ送られる。
// 状態の判定ロジック（通話中か、セットアップ表示が必要か等）は src/main/live-state-policy.ts を共用している。
import type {
  HostPublicPermissions,
  HostPublicState,
  LiveHostApi,
} from '../shared/host-api.ts';
import {
  isActiveLiveCall,
  shouldRenderSetup,
  shouldShowCameraPreview,
} from '../main/live-state-policy.ts';
import { SettingsPanel } from './settings-panel.ts';
import {
  liveText,
  displayLiveMessage,
  type LiveLanguage,
  type LiveMessageKey,
} from '@qwen-code/qwen-live/i18n';
import { uiText, uiLabel, localizeUi } from './ui-text.ts';
import { makeOverlayDraggable } from './overlay-drag.ts';
import { applyTheme } from './theme.ts';
import {
  OVERLAY_GEOMETRY,
  type OverlayLayout,
} from '../shared/overlay-geometry.ts';

// 【補足】アイコン名のユニオン型（文字列リテラル型の列挙。Java の enum に近い役割）と、
// 各アイコンの SVG パス（viewBox 24x24 の d 属性）の対応表。Record<Icon, string[]> により全アイコンの定義漏れが型エラーになる。
type Icon =
  | 'microphone'
  | 'microphoneOff'
  | 'speaker'
  | 'speakerOff'
  | 'play'
  | 'stop'
  | 'settings'
  | 'eye'
  | 'eyeOff'
  | 'quit';
const ICONS: Record<Icon, string[]> = {
  microphone: [
    'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V5Z',
    'M5 10v2a7 7 0 0 0 14 0v-2',
    'M12 19v3',
  ],
  microphoneOff: [
    'm2 2 20 20',
    'M9 9v3a3 3 0 0 0 5.1 2.1',
    'M15 9V5a3 3 0 0 0-5.94-.6',
    'M5 10v2a7 7 0 0 0 12 4.9',
    'M12 19v3',
  ],
  speaker: [
    'M11 5 6 9H2v6h4l5 4V5Z',
    'M15 9a4 4 0 0 1 0 6',
    'M18 6a8 8 0 0 1 0 12',
  ],
  speakerOff: ['M11 5 6 9H2v6h4l5 4V5Z', 'm16 9 6 6', 'm22 9-6 6'],
  play: ['m8 4 12 8-12 8V4Z'],
  stop: ['M6 6h12v12H6z'],
  settings: [
    'M9.7 2h4.6l.5 2.7 2 .9 2.3-1.4 2.3 4-1.8 1.8.2 2.2 1.6 2-2.3 4-2.6-.9-1.8 1.3L14 22h-4l-.7-3.4-1.8-1.3-2.6.9-2.3-4 1.6-2 .2-2.2L2.6 8.2l2.3-4 2.3 1.4 2-.9L9.7 2Z',
    'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z',
  ],
  eye: [
    'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z',
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  ],
  eyeOff: [
    'm3 3 18 18',
    'M10 5.2A12 12 0 0 1 12 5c6.5 0 10 7 10 7a19 19 0 0 1-3 4',
    'M6 6C3.5 8 2 12 2 12s3.5 7 10 7a12 12 0 0 0 5-1',
    'M9 9a4 4 0 0 0 6 6',
  ],
  quit: ['M12 2v10', 'M6 5a9 9 0 1 0 12 0'],
};

// 【補足】以下は DOM 操作の小さなヘルパー。text/label/icon は値が変わったときだけ DOM を書き換える
// （update() は状態更新のたびに全体を再適用するため、無駄な再描画や MutationObserver の発火を抑える）。
// button(): data-live-interactive 付きのボタンを作る（この属性がある要素上ではオーバーレイのクリック透過が解除される）。
// place(): OVERLAY_GEOMETRY の矩形どおりに絶対配置する。
function text(element: HTMLElement, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

function label(element: HTMLButtonElement, value: string): void {
  if (element.getAttribute('aria-label') !== value)
    element.setAttribute('aria-label', value);
  element.title = value;
}

function button(value: LiveMessageKey, action: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.dataset.liveInteractive = '';
  uiLabel(element, value);
  element.addEventListener('click', action);
  return element;
}

function icon(element: HTMLButtonElement, name: Icon): void {
  if (element.dataset.icon === name) return;
  element.dataset.icon = name;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const value of ICONS[name]) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', value);
    path.setAttribute(
      'fill',
      name === 'stop' || name === 'play' ? 'currentColor' : 'none',
    );
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
  }
  element.replaceChildren(svg);
}

function place(
  element: HTMLElement,
  rect: { x: number; y: number; width: number; height: number },
): void {
  element.style.left = `${rect.x}px`;
  element.style.top = `${rect.y}px`;
  element.style.width = `${rect.width}px`;
  element.style.height = `${rect.height}px`;
}

// 【補足】フィールドの多くは「DOM 要素をフィールド初期化子で生成」している。button() のコールバック内の this は
// アロー関数なのでインスタンスを指す（呼ばれるのはクリック時＝コンストラクタ完了後なので安全）。
// 主な状態フィールド:
// - controlsVisible / hovering / keyboardMode / hideTimer: オーブのツールバー表示制御（ホバー離脱 1 秒後に隠す）
// - busy: API 呼び出し中（多重操作防止）。quitting / quitFailed: アプリ終了処理の状態
// - hasShownOrb: 一度オーブを表示したら、終了処理中にセットアップ画面へ戻らないようにするためのフラグ
// - previewExpanded / previewAttached: カメラプレビューの開閉と <video> 差し込み済みか
// - overlayLayout / receivedOverlayOffset: ウィンドウレイアウト種別と、ドラッグによる表示オフセット
// - inputScale / inputReleaseTimer: マイク入力レベルに応じたオーブの拡大率アニメーション
// - removers: dispose 時に呼ぶ購読解除関数の一覧
export class LiveView {
  private readonly setup = document.createElement('section');
  private readonly setupMessage = document.createElement('p');
  private readonly setupShortcut = document.createElement('span');
  private readonly setupScreen = button(
    'ui.screen',
    () => void this.action(() => this.api.setVisualSource('screen')),
  );
  private readonly setupCamera = button(
    'ui.camera',
    () => void this.action(() => this.api.setVisualSource('camera')),
  );
  private readonly setupQuit = button('ui.quit', () => void this.quit());
  private readonly permissionRows = new Map<
    keyof HostPublicPermissions,
    { row: HTMLElement; status: HTMLElement; grant: HTMLButtonElement }
  >();
  private readonly surface = document.createElement('section');
  private readonly dock = document.createElement('div');
  private readonly orb = button('ui.controls', () => this.showControls());
  private readonly toolbar = document.createElement('div');
  private readonly microphone = button(
    'ui.muteInput',
    () =>
      void this.action(() =>
        this.api.setInputMuted(!this.state?.live.inputMuted),
      ),
  );
  private readonly speaker = button(
    'ui.muteOutput',
    () =>
      void this.action(() =>
        this.api.setOutputMuted(!this.state?.live.outputMuted),
      ),
  );
  private readonly call = button('ui.startCall', () => void this.toggleCall());
  private readonly settingsButton = button('ui.settings', () =>
    this.settings.show(this.settingsButton),
  );
  private readonly quitButton = button('ui.quit', () => void this.quit());
  private readonly status = document.createElement('div');
  private readonly statusPrimary = document.createElement('span');
  private readonly statusAudio = document.createElement('span');
  private readonly permissionLink = button(
    'ui.openPermission',
    () => void this.action(() => this.api.openWebShellForPermission()),
  );
  private readonly caption = document.createElement('div');
  private readonly preview = document.createElement('div');
  private readonly previewBadge = document.createElement('span');
  private readonly previewToggle = button('ui.hidePreview', () => {
    this.previewExpanded = !this.previewExpanded;
    if (this.state) this.update(this.state);
  });
  private readonly settings: SettingsPanel;
  private state?: HostPublicState;
  private controlsVisible = false;
  private hovering = false;
  private subagentsHovered = false;
  private keyboardMode = false;
  private hideTimer?: ReturnType<typeof setTimeout>;
  private busy = false;
  private quitting = false;
  private quitFailed = false;
  private hasShownOrb = false;
  private error = '';
  private previewExpanded = true;
  private previewAttached = false;
  private overlayLayout?: OverlayLayout;
  private receivedOverlayOffset = false;
  private disposed = false;
  private inputScale = 1;
  private inputReleaseTimer?: ReturnType<typeof setTimeout>;
  private renderedLanguage?: LiveLanguage;
  private readonly removers: Array<() => void> = [];
  // 【補足】Tab キーでキーボード操作モードに入り、ポインター操作やウィンドウのフォーカス喪失で解除する。
  // キーボードモード中はフォーカスがドック内にある限りツールバーとサブエージェント表示を保持する。
  private readonly keydown = (event: KeyboardEvent) => {
    if (event.key === 'Tab') this.keyboardMode = true;
  };
  private readonly pointerdown = () => {
    this.keyboardMode = false;
    this.syncSubagentsHover();
  };
  private readonly windowBlur = () => {
    this.keyboardMode = false;
    this.hovering = false;
    this.syncSubagentsHover();
  };

  // 【補足】コンストラクタで DOM ツリーを一度だけ組み立て、イベントリスナーを登録する。以後の表示更新は
  // update() が要素の hidden / disabled / 文言 / クラスを切り替えるだけで、要素の作り直しはしない。
  constructor(
    private readonly app: HTMLElement,
    private readonly api: LiveHostApi,
  ) {
    this.setup.className = 'setup-panel';
    this.setup.dataset.liveInteractive = '';
    const header = document.createElement('header');
    header.className = 'setup-header';
    header.dataset.liveDrag = '';
    const title = document.createElement('strong');
    uiText(title, 'ui.appName');
    this.setupShortcut.className = 'shortcut';
    header.append(title, this.setupShortcut);
    makeOverlayDraggable(header, api);
    this.setupMessage.className = 'setup-message';
    const sources = document.createElement('div');
    sources.className = 'setup-source settings-options';
    sources.setAttribute('role', 'group');
    uiLabel(sources, 'ui.videoSource');
    uiText(this.setupScreen, 'ui.screen');
    uiText(this.setupCamera, 'ui.camera');
    this.setupScreen.disabled = this.setupCamera.disabled = true;
    sources.append(this.setupScreen, this.setupCamera);
    const hint = document.createElement('p');
    hint.className = 'settings-hint';
    uiText(hint, 'ui.setupHint');
    // 【補足】OS 権限（マイク・カメラ・アクセシビリティ・画面収録）ごとの行を作る。`as const` で
    // タプル配列の各要素をリテラル型に固定し、permission が HostPublicPermissions のキー型として扱えるようにしている。
    // 「許可」ボタンは api.requestPermission() → メインで OS の権限ダイアログ/設定画面を開く。
    const permissions = document.createElement('div');
    permissions.className = 'permissions';
    for (const [permission, name, allow] of [
      ['microphone', 'ui.microphone', 'ui.allowMicrophone'],
      ['camera', 'ui.camera', 'ui.allowCamera'],
      ['accessibility', 'ui.accessibility', 'ui.allowAccessibility'],
      ['screenRecording', 'ui.screenRecording', 'ui.allowScreenRecording'],
    ] as const) {
      const row = document.createElement('div');
      row.className = 'permission';
      row.hidden = true;
      row.dataset.permission = permission;
      const title = document.createElement('span');
      uiText(title, name);
      const status = document.createElement('span');
      status.className = 'permission-status';
      const grant = button(
        allow,
        () => void this.action(() => this.api.requestPermission(permission)),
      );
      uiText(grant, 'ui.allow');
      grant.disabled = true;
      row.append(title, status, grant);
      permissions.append(row);
      this.permissionRows.set(permission, { row, status, grant });
    }
    uiText(this.setupQuit, 'ui.quit');
    this.setupQuit.className = 'setup-quit';
    this.setup.append(
      header,
      this.setupMessage,
      sources,
      hint,
      permissions,
      this.setupQuit,
    );
    // 【補足】音声サーフェス: オーブ（orbMotion は拡大アニメーション分の余白を含む外枠、core が実体の円）と
    // ツールバー（マイク・スピーカー・通話・設定・終了）を dock にまとめ、ステータス・字幕・プレビューを配置する。
    this.surface.className = 'voice-surface';
    this.dock.className = 'orb-dock';
    this.orb.className = 'voice-orb idle';
    this.orb.dataset.liveDrag = '';
    this.orb.title = liveText('en', 'ui.dragHint');
    const core = document.createElement('span');
    core.className = 'orb-core';
    this.orb.append(core);
    place(this.orb, OVERLAY_GEOMETRY.orbMotion);
    place(core, {
      x: (OVERLAY_GEOMETRY.orbMotion.width - OVERLAY_GEOMETRY.orb.width) / 2,
      y: (OVERLAY_GEOMETRY.orbMotion.height - OVERLAY_GEOMETRY.orb.height) / 2,
      width: OVERLAY_GEOMETRY.orb.width,
      height: OVERLAY_GEOMETRY.orb.height,
    });
    makeOverlayDraggable(this.orb, api);
    this.toolbar.className = 'voice-controls';
    this.toolbar.setAttribute('role', 'toolbar');
    uiLabel(this.toolbar, 'ui.toolbar');
    this.toolbar.dataset.liveInteractive = '';
    place(this.toolbar, OVERLAY_GEOMETRY.toolbar);
    this.call.className = 'primary';
    this.quitButton.className = 'quit-control';
    icon(this.microphone, 'microphone');
    icon(this.speaker, 'speaker');
    icon(this.call, 'play');
    icon(this.settingsButton, 'settings');
    this.settingsButton.className = 'settings-control';
    icon(this.quitButton, 'quit');
    this.settingsButton.setAttribute('aria-haspopup', 'dialog');
    this.toolbar.append(
      this.microphone,
      this.speaker,
      this.call,
      this.settingsButton,
      this.quitButton,
    );
    this.dock.append(this.orb, this.toolbar);
    this.status.className = 'voice-status';
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    place(this.status, OVERLAY_GEOMETRY.status);
    this.statusPrimary.className = 'voice-status-primary';
    this.statusPrimary.dataset.liveInteractive = '';
    this.statusAudio.className = 'voice-status-audio';
    this.statusAudio.hidden = true;
    this.permissionLink.className = 'permission-link';
    uiText(this.permissionLink, 'ui.openPermission');
    this.status.append(
      this.statusPrimary,
      this.permissionLink,
      this.statusAudio,
    );
    this.caption.className = 'voice-caption';
    this.caption.setAttribute('role', 'status');
    place(this.caption, OVERLAY_GEOMETRY.caption);
    this.preview.className = 'camera-preview';
    place(this.preview, OVERLAY_GEOMETRY.preview);
    const slot = document.createElement('div');
    slot.className = 'camera-preview-slot';
    slot.dataset.liveCameraPreview = '';
    this.previewBadge.className = 'camera-preview-badge';
    this.preview.append(slot, this.previewBadge);
    this.previewToggle.className = 'preview-toggle';
    this.previewToggle.hidden = true;
    this.previewToggle.setAttribute('aria-controls', 'camera-preview');
    this.preview.id = 'camera-preview';
    place(this.previewToggle, OVERLAY_GEOMETRY.previewToggle);
    icon(this.previewToggle, 'eye');
    this.dock.append(this.previewToggle);
    this.surface.append(this.preview, this.caption, this.status, this.dock);
    // 【補足】設定パネルの開閉コールバック: 開いている間は背面の UI を inert（操作・フォーカス不可）にし、
    // ツールバーを表示し続ける。エラーコールバックは設定操作の失敗をステータス欄に表示するため。
    this.settings = new SettingsPanel(
      api,
      (open) => {
        this.surface.inert = this.setup.inert = open;
        this.syncSubagentsHover();
        this.settingsButton.setAttribute('aria-expanded', String(open));
        if (open) this.showControls();
        else this.scheduleHide();
      },
      (error) => {
        this.error = error;
        if (this.state) this.update(this.state);
      },
    );
    this.app.append(this.setup, this.surface, this.settings.element);
    // 【補足】ホバー/フォーカスでツールバーを表示し、同時にサブエージェント一覧ウィンドウの表示要求
    // （syncSubagentsHover → 'live:subagents:orb-hover'）をメインへ送る。
    this.orb.addEventListener('pointerenter', () => {
      this.hovering = true;
      this.showControls();
      this.syncSubagentsHover(undefined, true);
    });
    this.dock.addEventListener('pointerenter', () => {
      this.hovering = true;
      if (this.controlsVisible) this.cancelHide();
      this.syncSubagentsHover(undefined, true);
    });
    this.dock.addEventListener('pointerleave', () => {
      this.hovering = false;
      this.scheduleHide();
      this.syncSubagentsHover();
    });
    this.dock.addEventListener('focusin', () => {
      if (this.keyboardMode) this.showControls();
      this.syncSubagentsHover();
    });
    this.dock.addEventListener('focusout', (event) => {
      this.scheduleHide();
      this.syncSubagentsHover(event.relatedTarget);
    });
    document.addEventListener('keydown', this.keydown);
    document.addEventListener('pointerdown', this.pointerdown, true);
    this.app.ownerDocument.defaultView?.addEventListener(
      'blur',
      this.windowBlur,
    );
    // 【補足】メインからの「設定を閉じて」通知（フォーカス喪失などで操作状態をリセットしたとき、
    // src/main/index.ts の dismissSettings()）と、表示オフセット通知を購読する。
    this.removers.push(this.api.onSettingsDismiss(() => this.settings.hide()));
    this.removers.push(
      this.api.onOverlayOffset((offset) => {
        this.receivedOverlayOffset = true;
        this.applyOverlayOffset(offset);
      }),
    );
    this.setControls(false);
    this.setup.hidden = false;
    this.surface.hidden = true;
    this.setupMessage.textContent = liveText('en', 'ui.connecting');
  }

  // 【補足】メインから届いた状態を画面全体に反映する（状態 push のたびに毎回全項目を再計算する宣言的な作り）。
  // 主な処理順:
  // 1. テーマ・言語の反映（言語が変わったときだけ localizeUi で一括翻訳）
  // 2. セットアップ画面と音声サーフェスのどちらを出すか決定
  // 3. オーブの状態クラス、各ボタンのラベル・アイコン・押下状態・無効化
  // 4. ステータス文言（終了中 > 終了失敗 > エラー/メッセージ > 通話状態に応じた既定文言 の優先順）
  // 5. 字幕（スピーカーミュート時のみ応答テキストを表示）、カメラプレビューとバッジ
  // 6. ウィンドウレイアウト（setup / orb-preview / orb）が変わったらメインに通知してウィンドウサイズを変えてもらう
  // 7. セットアップ画面の映像ソースボタンと権限行の表示
  update(state: HostPublicState): void {
    if (this.disposed) return;
    applyTheme(this.app.ownerDocument, state.resolvedTheme);
    const language = state.language ?? 'en';
    if (this.renderedLanguage !== language) {
      localizeUi(this.app, language);
      this.renderedLanguage = language;
      this.app.ownerDocument.documentElement.lang = language;
      this.orb.title = liveText(language, 'ui.dragHint');
      // 【補足】CSS の content で使うため、JSON.stringify で引用符付きの CSS 文字列にしてカスタムプロパティへ渡す。
      this.preview.style.setProperty(
        '--camera-connecting-text',
        JSON.stringify(liveText(language, 'ui.previewConnecting')),
      );
    }
    // 【補足】映像ソースがカメラに切り替わった瞬間はプレビューを開いた状態に戻す。
    if (
      state.visualInput?.source === 'camera' &&
      this.state?.visualInput?.source !== 'camera'
    )
      this.previewExpanded = true;
    this.state = state;
    if (!this.receivedOverlayOffset)
      this.applyOverlayOffset(state.overlayOffset ?? { x: 0, y: 0 });
    this.settings.update(state);
    const quitting = this.quitting || state.quitState === 'pending';
    const quitFailed = this.quitFailed || state.quitState === 'failed';
    if (quitting) this.settings.hide();
    const needsSetup = shouldRenderSetup(
      state.live,
      state.connection === 'ready',
    );
    // 【補足】終了処理中は接続が切れてセットアップ条件になりがちだが、一度オーブを出していれば
    // セットアップ画面へ切り替えず、オーブ上で「終了中」「終了失敗」を見せる。
    if (!needsSetup) this.hasShownOrb = true;
    const setup = needsSetup && !(this.hasShownOrb && (quitting || quitFailed));
    this.setup.hidden = !setup;
    this.surface.hidden = setup;
    const active = isActiveLiveCall(state.live);
    const orbState = quitFailed
      ? 'error'
      : quitting
        ? 'stopping'
        : state.live.state;
    this.orb.className = `voice-orb ${orbState}${state.visualInput?.source === 'camera' ? ' camera-source' : ''}`;
    if (
      state.live.state !== 'listening' ||
      state.live.inputMuted ||
      quitting ||
      quitFailed
    )
      this.resetInputScale();
    label(
      this.call,
      liveText(language, active ? 'ui.endCall' : 'ui.startCall'),
    );
    this.call.title = liveText(language, 'ui.shortcutAction', {
      action: liveText(language, active ? 'ui.endCall' : 'ui.startCall'),
      shortcut: state.live.shortcut,
    });
    icon(this.call, active ? 'stop' : 'play');
    label(
      this.microphone,
      liveText(
        language,
        state.live.inputMuted ? 'ui.unmuteInput' : 'ui.muteInput',
      ),
    );
    label(
      this.speaker,
      liveText(
        language,
        state.live.outputMuted ? 'ui.unmuteOutput' : 'ui.muteOutput',
      ),
    );
    this.microphone.setAttribute(
      'aria-pressed',
      String(state.live.inputMuted === true),
    );
    this.speaker.setAttribute(
      'aria-pressed',
      String(state.live.outputMuted === true),
    );
    icon(
      this.microphone,
      state.live.inputMuted ? 'microphoneOff' : 'microphone',
    );
    icon(this.speaker, state.live.outputMuted ? 'speakerOff' : 'speaker');
    // 【補足】pending: 操作中・終了中・終了失敗のいずれかなら、ほぼすべての操作ボタンを無効化する。
    const pending = this.busy || quitting || quitFailed;
    this.call.disabled =
      pending ||
      state.connection !== 'ready' ||
      state.live.state === 'stopping';
    this.microphone.disabled = this.speaker.disabled =
      pending ||
      state.connection !== 'ready' ||
      state.live.state === 'stopping';
    this.settingsButton.disabled = pending || state.connection !== 'ready';
    this.quitButton.disabled = this.setupQuit.disabled = quitting;
    const quitError = quitFailed ? liveText(language, 'ui.quitFailed') : '';
    const status = quitting
      ? liveText(language, 'ui.quitting')
      : quitError ||
        displayLiveMessage(
          language,
          this.error ||
            state.live.statusText ||
            state.visualError ||
            state.live.message ||
            '',
        ) ||
        liveText(
          language,
          (
            {
              idle: 'ui.ready',
              starting: 'ui.starting',
              listening: 'ui.listening',
              thinking: 'ui.thinking',
              speaking: 'ui.speaking',
              stopping: 'ui.stopping',
              error: 'ui.callEnded',
              unavailable: 'ui.unavailable',
            } as const
          )[state.live.state],
        );
    text(this.statusPrimary, status ?? '');
    this.statusPrimary.title = status ?? '';
    const audioStatusKey = state.live.inputMuted
      ? state.live.outputMuted
        ? 'ui.micAndSpeakerMuted'
        : 'ui.micOff'
      : state.live.outputMuted
        ? 'ui.speakerMuted'
        : undefined;
    text(
      this.statusAudio,
      audioStatusKey ? liveText(language, audioStatusKey) : '',
    );
    this.statusAudio.hidden = !audioStatusKey;
    this.status.classList.toggle('has-audio-status', Boolean(audioStatusKey));
    this.status.classList.toggle(
      'error',
      Boolean(
        quitFailed ||
          this.error ||
          state.live.state === 'error' ||
          state.visualError,
      ),
    );
    // 【補足】エージェントのツール実行に承認待ち（pendingPermission）があるときは、ステータスの代わりに
    // 「Web Shell で承認を開く」リンクを表示する（承認 UI は Web Shell 側にある）。
    const showPermission =
      Boolean(state.live.pendingPermission) && !quitting && !quitFailed;
    this.statusPrimary.hidden = showPermission;
    this.permissionLink.hidden = !showPermission;
    this.permissionLink.disabled = pending;
    // 【補足】スピーカーをミュートしているときだけ、応答内容を字幕として表示する（音の代わりに読めるように）。
    const caption = state.live.outputMuted ? (state.live.caption ?? '') : '';
    text(this.caption, caption);
    this.caption.hidden = !caption;
    this.caption.scrollTop = this.caption.scrollHeight;
    const cameraAvailable =
      !setup &&
      !quitting &&
      !quitFailed &&
      shouldShowCameraPreview(
        state.live,
        state.visualInput,
        state.connection === 'ready',
      );
    const preview = cameraAvailable && this.previewExpanded;
    this.preview.hidden = !preview;
    this.preview.style.top = `${caption ? OVERLAY_GEOMETRY.previewWithCaption.y : OVERLAY_GEOMETRY.preview.y}px`;
    this.previewToggle.hidden = !cameraAvailable;
    this.previewToggle.disabled = pending;
    this.previewToggle.setAttribute(
      'aria-pressed',
      String(this.previewExpanded),
    );
    label(
      this.previewToggle,
      liveText(
        language,
        this.previewExpanded ? 'ui.hidePreview' : 'ui.showPreview',
      ),
    );
    icon(this.previewToggle, this.previewExpanded ? 'eye' : 'eyeOff');
    text(
      this.previewBadge,
      state.visualReady
        ? liveText(language, 'ui.cameraBadge', {
            mode: liveText(
              language,
              active
                ? state.visualInput?.mode === 'live-feed'
                  ? 'ui.liveFeed'
                  : 'ui.onDemand'
                : 'ui.localPreview',
            ),
          })
        : liveText(language, 'ui.cameraConnecting'),
    );
    // 【補足】プレビュー枠が初めて表示可能になったら、preload のカメラエンジンに <video> を差し込ませる。
    if (cameraAvailable && !this.previewAttached) {
      this.api.attachCameraPreview();
      this.previewAttached = true;
    }
    // 【補足】ウィンドウのレイアウト種別を決め、変化したときだけ api.setOverlayLayout()（'live:overlay-layout'）で
    // メインに通知する。メインはレイアウトに応じてオーバーレイウィンドウの大きさ（OVERLAY_GEOMETRY.bounds）を変える。
    const reservePreview =
      this.previewExpanded &&
      state.visualInput?.source === 'camera' &&
      state.connection === 'ready' &&
      !quitting &&
      !quitFailed;
    const layout: OverlayLayout = setup
      ? 'setup'
      : reservePreview
        ? 'orb-preview'
        : 'orb';
    if (layout !== this.overlayLayout) {
      this.overlayLayout = layout;
      this.api.setOverlayLayout(layout);
    }
    text(this.setupShortcut, state.live.shortcut);
    text(
      this.setupMessage,
      quitting
        ? liveText(language, 'ui.quitting')
        : quitError ||
            displayLiveMessage(
              language,
              this.error || state.live.message || state.connectionError || '',
            ) ||
            (state.connection === 'ready'
              ? liveText(language, 'ui.allowRequired')
              : liveText(language, 'ui.waiting')),
    );
    for (const [control, selected] of [
      [this.setupScreen, state.visualInput?.source === 'screen'],
      [this.setupCamera, state.visualInput?.source === 'camera'],
    ] as const) {
      control.disabled =
        pending || state.connection !== 'ready' || !state.visualInput;
      control.classList.toggle('selected', selected);
      control.setAttribute('aria-pressed', String(selected));
    }
    // 【補足】必要な権限の行だけを表示する。マイクは常に必要。カメラ入力ならカメラ権限、画面入力なら
    // 画面収録権限と（live-feed 以外＝オンデマンド時の）アクセシビリティ権限が対象になる。
    for (const [permission, controls] of this.permissionRows) {
      const relevant =
        permission === 'microphone' ||
        (state.visualInput?.source === 'camera'
          ? permission === 'camera'
          : permission !== 'camera' &&
            (permission !== 'accessibility' ||
              state.visualInput?.mode !== 'live-feed'));
      controls.row.hidden = state.connection !== 'ready' || !relevant;
      const granted = state.permissions[permission] === 'granted';
      text(
        controls.status,
        liveText(language, granted ? 'ui.allowed' : 'ui.required'),
      );
      controls.status.classList.toggle('granted', granted);
      controls.grant.hidden = granted;
      controls.grant.disabled = pending;
    }
    this.syncSubagentsHover();
  }

  // 【補足】マイク入力レベル（0〜1）に応じてオーブを拡大する（CSS 変数 --input-scale）。listening 中のみ有効。
  // 拡大は即座に追従、縮小は前回値との補間（0.75 倍ずつ減衰）でなめらかにする。新しいレベルが 32ms 来なければ
  // レベル 0 として再計算し、拡大率が 1 に戻るまで減衰させ続ける（アタック速め・リリース遅めのメーター動作）。
  setInputLevel(level: number): void {
    if (
      this.disposed ||
      this.state?.live.state !== 'listening' ||
      this.state.live.inputMuted ||
      this.state.quitState ||
      this.quitting ||
      this.quitFailed
    )
      return;
    const bounded = Number.isFinite(level)
      ? Math.min(1, Math.max(0, level))
      : 0;
    const target =
      1 + Math.min(0.3, Math.sqrt(Math.max(0, bounded - 0.005)) * 1.25);
    this.inputScale =
      target > this.inputScale
        ? target
        : target + (this.inputScale - target) * 0.75;
    if (this.inputScale - 1 < 0.003) this.inputScale = 1;
    this.orb.style.setProperty('--input-scale', String(this.inputScale));
    if (this.inputReleaseTimer !== undefined)
      clearTimeout(this.inputReleaseTimer);
    this.inputReleaseTimer = setTimeout(() => {
      this.inputReleaseTimer = undefined;
      this.setInputLevel(0);
    }, 32);
    if (this.inputScale === 1) {
      clearTimeout(this.inputReleaseTimer);
      this.inputReleaseTimer = undefined;
    }
  }

  private resetInputScale(): void {
    if (this.inputReleaseTimer !== undefined)
      clearTimeout(this.inputReleaseTimer);
    this.inputReleaseTimer = undefined;
    this.inputScale = 1;
    this.orb.style.setProperty('--input-scale', '1');
  }

  // 【補足】サーフェス全体を CSS transform でずらす。メイン（src/main/index.ts）がウィンドウを要求位置へ
  // 動かしたとき、OS（macOS のメニューバー回避など）が実際に置いた位置との差を 'live:overlay-offset' で送ってくるので、
  // その差分だけ描画をずらして見た目の位置を合わせる。
  private applyOverlayOffset(offset: { x: number; y: number }): void {
    if (this.disposed) return;
    const transform = `translate(${offset.x}px, ${offset.y}px)`;
    if (this.surface.style.transform !== transform)
      this.surface.style.transform = transform;
  }

  dispose(): void {
    this.settings.dispose();
    this.disposed = true;
    if (this.subagentsHovered) this.api.setSubagentsHover?.(false);
    this.resetInputScale();
    this.cancelHide();
    document.removeEventListener('keydown', this.keydown);
    document.removeEventListener('pointerdown', this.pointerdown, true);
    this.app.ownerDocument.defaultView?.removeEventListener(
      'blur',
      this.windowBlur,
    );
    for (const remove of this.removers) remove();
  }

  // 【補足】通話ボタン: 通話中なら stop、そうでなければ toggle（開始）を呼ぶ。
  private async toggleCall(): Promise<void> {
    if (!this.state || this.busy) return;
    const active = isActiveLiveCall(this.state.live);
    await this.action(() => (active ? this.api.stop() : this.api.toggle()));
  }

  // 【補足】アプリ終了。終了中表示にしてから api.quit()（'live:quit'）を待ち、失敗したらエラーを表示する。
  private async quit(): Promise<void> {
    if (this.quitting) return;
    this.quitting = true;
    this.quitFailed = false;
    this.error = '';
    if (this.state) this.update(this.state);
    try {
      await this.api.quit();
    } catch (error) {
      this.quitFailed = true;
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.quitting = false;
      if (this.state) this.update(this.state);
    }
  }

  // 【補足】ボタン操作の共通ラッパー。実行中は busy にしてボタンを無効化し、例外はメッセージを
  // ステータス欄に表示する（Promise の失敗を UI に反映し、未処理の reject を残さない）。
  private async action(run: () => Promise<void>): Promise<void> {
    if (this.busy || this.quitting || this.quitFailed || this.state?.quitState)
      return;
    this.busy = true;
    this.error = '';
    if (this.state) this.update(this.state);
    try {
      await run();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
      if (this.state) this.update(this.state);
    }
  }

  private showControls(): void {
    this.cancelHide();
    this.setControls(true);
  }

  // 【補足】オーブ周辺へのホバー（またはキーボードフォーカス）状態をメインへ伝え、サブエージェント一覧ウィンドウ
  // （src/main/subagents-windows.ts）の表示・非表示を制御する。接続済みでサブエージェント情報（subagentsV1）が
  // あるときだけ hovered=true になる。状態が変わったときだけ送るが、force 指定時は true を再送する
  // （オーブに再び入ったときにウィンドウ側の表示タイマーをリセットさせるため、と思われる【推測】）。
  // `focused instanceof this.app.ownerDocument.defaultView!.Node` の `!` は非 null アサーション（null でないと型に伝える）。
  private syncSubagentsHover(
    focused: EventTarget | null = document.activeElement,
    force = false,
  ): void {
    const keyboardHeld =
      this.keyboardMode &&
      focused instanceof this.app.ownerDocument.defaultView!.Node &&
      this.dock.contains(focused);
    this.api.setSubagentsKeyboardHeld?.(
      keyboardHeld && !this.surface.hidden && !this.surface.inert,
    );
    const hovered =
      !this.disposed &&
      !this.surface.hidden &&
      !this.surface.inert &&
      !this.quitting &&
      !this.state?.quitState &&
      this.state?.connection === 'ready' &&
      Boolean(this.state.subagentsV1) &&
      (this.hovering ||
        (this.keyboardMode &&
          focused instanceof this.app.ownerDocument.defaultView!.Node &&
          this.dock.contains(focused)));
    if (hovered === this.subagentsHovered && !(force && hovered)) return;
    this.subagentsHovered = hovered;
    this.api.setSubagentsHover?.(hovered);
  }

  // 【補足】ツールバーの表示切替。非表示時は inert と aria-hidden で操作・読み上げ対象から外す。
  private setControls(visible: boolean): void {
    this.controlsVisible = visible;
    this.dock.classList.toggle('controls-visible', visible);
    this.toolbar.inert = !visible;
    this.toolbar.setAttribute('aria-hidden', String(!visible));
  }

  private cancelHide(): void {
    if (this.hideTimer !== undefined) clearTimeout(this.hideTimer);
    this.hideTimer = undefined;
  }

  // 【補足】1 秒後にツールバーを隠す。その時点でホバー中・設定パネル表示中・キーボードフォーカスがドック内なら隠さない。
  private scheduleHide(): void {
    this.cancelHide();
    this.hideTimer = setTimeout(() => {
      this.hideTimer = undefined;
      if (
        !this.hovering &&
        !this.settings.isOpen &&
        !(this.keyboardMode && this.dock.contains(document.activeElement))
      )
        this.setControls(false);
    }, 1000);
  }
}
