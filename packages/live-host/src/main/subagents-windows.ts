// 【補足】このファイルの役割: Live Host のオーバーレイ（球体 orb）の横に出る「サブエージェント」小窓
// （Electron の BrowserWindow）を管理する。親エージェントが起動した子タスク（サブエージェント）の
// 一覧・詳細を表示し、停止や権限許可／拒否といった操作（control）をデーモンへ中継する。
// - 生成: packages/live-host/src/main/index.ts の app.whenReady() で new SubagentsWindows({...})。
//   anchor（orb の画面上の矩形）・hoverRegions・requestControl（daemon.requestSubagents）が注入される。
// - 更新: index.ts の publishState() / onSubagents コールバックから update()、テーマ変更で setTheme()、
//   orb のホバーやキーボード操作で setOrbHovered() / setOrbKeyboardHeld() が呼ばれる。
// - レンダラー側: renderer/subagents.html（src/renderer/subagents-main.ts）と preload/subagents.ts が
//   'live:subagents:*' チャネルで IPC 通信する。
//
// 表示モード（mode）は 3 種類:
//   'summary' … orb にホバーしたときだけ出る小さなピーク表示（132x62）。カーソルが離れると自動で閉じる。
//   'list' / 'detail' … クリックで展開した固定（pinned）パネル（330x430）。明示的に閉じるまで残る。
//
// セキュリティ: すべての IPC ハンドラで event.sender が自分のウィンドウの webContents か確認し、
// 他ウィンドウ（オーバーレイ等）からの偽装要求を拒否している。
import { BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import type { LiveLanguage } from '@qwen-code/qwen-live/i18n';
import {
  parseSubagentsControlRequest,
  type SubagentsControlRequest,
  type SubagentsControlResult,
  type SubagentsPage,
  type SubagentsSnapshot,
} from '@qwen-code/qwen-live/subagents';
import type { SubagentsWindowState } from '../shared/subagents-api.ts';
import type { LiveTheme, ResolvedTheme } from '../shared/theme.ts';
import {
  fitSubagentsBounds,
  subagentsSidecarBounds,
  type SubagentsSide,
} from './subagents-position.ts';
import type { DisplayWorkArea } from './overlay-position.ts';

// 【補足】コンストラクタ引数。
// - baseDirectory: preload・HTML の配置ディレクトリ（ビルド出力 dist。index.ts では __dirname）
// - anchor: orb の画面上の可視矩形を返す関数（非表示・セットアップ中は undefined）
// - hoverRegions: 「まだホバー中」とみなす領域群（orb・ツールバー・ステータス表示）。省略時は anchor のみ
// - requestControl: デーモンへのサブエージェント操作要求（一覧取得／停止／権限応答）。省略時は操作不可
type Options = {
  baseDirectory: string;
  anchor: () => DisplayWorkArea | undefined;
  hoverRegions?: () => readonly DisplayWorkArea[];
  requestControl?: (
    request: SubagentsControlRequest,
    instanceId: string,
  ) => Promise<SubagentsControlResult>;
};

// 【補足】主なフィールドの意味:
// - snapshot: デーモンから push される最新のサブエージェント状況（revision 付き）
// - page / pageOffset / pageError: requestControl({action:'list'}) で取得するページング済み一覧
// - pageGeneration: 一覧取得要求の世代番号。状態リセットのたびに増やし、古い応答を捨てるのに使う
// - refreshTask / refreshAgain: 実行中の一覧取得 Promise と、実行中に再取得要求が来たことのフラグ
//   （同時に 1 本だけ走らせ、終わったら必要に応じてもう 1 回だけ取り直す）
// - orbHovered / sideHovered / *KeyboardHeld: orb またはこの窓がホバー／キーボードフォーカス中か
// - blocked / dragging: 設定パネル表示中・orb ドラッグ中はピーク表示を出さない
// - cursorTimer / outsideSince: summary 表示中にカーソル位置をポーリングし、外れて 1 秒経ったら閉じる
// - instanceId: 接続先デーモンのインスタンス識別子。変われば別デーモンなので状態を破棄する
export class SubagentsWindows {
  private window?: BrowserWindow;
  private snapshot?: SubagentsSnapshot;
  private language: LiveLanguage = 'en';
  private theme: LiveTheme = 'system';
  private appearance: ResolvedTheme = 'dark';
  private connected = false;
  private selectedId?: string;
  private mode: SubagentsWindowState['mode'] = 'summary';
  private side?: SubagentsSide;
  private orbHovered = false;
  private sideHovered = false;
  private orbKeyboardHeld = false;
  private sideKeyboardHeld = false;
  private blocked = false;
  private dragging = false;
  private cursorTimer?: ReturnType<typeof setTimeout>;
  private outsideSince?: number;
  private disposed = false;
  private instanceId?: string;
  private controlsAvailable = false;
  private page?: SubagentsPage;
  private pageOffset = 0;
  private pageError?: SubagentsWindowState['pageError'];
  private pageGeneration = 0;
  private refreshTask?: Promise<void>;
  private refreshAgain = false;

  // 【補足】コンストラクタでレンダラーからの IPC を登録する。
  // ipcMain.handle は invoke（Promise で応答を返す要求／応答型）、ipcMain.on は send（一方向通知）用。
  // 引数は `unknown` で受けて typeof 等で実行時検証する（レンダラーは信頼境界の外とみなす）。
  constructor(private readonly options: Options) {
    ipcMain.handle('live:subagents:get-state', (event) =>
      this.stateFor(event.sender),
    );
    ipcMain.on('live:subagents:hover', (event, hovered: unknown) => {
      if (
        event.sender !== this.window?.webContents ||
        typeof hovered !== 'boolean'
      )
        return;
      this.sideHovered = hovered;
      this.noteHover();
    });
    ipcMain.on('live:subagents:keyboard', (event, held: unknown) => {
      if (
        event.sender !== this.window?.webContents ||
        typeof held !== 'boolean'
      )
        return;
      this.sideKeyboardHeld = held;
      this.noteHover();
    });
    ipcMain.handle('live:subagents:expand', (event) => {
      if (
        event.sender !== this.window?.webContents ||
        !this.snapshot ||
        !this.connected
      )
        return;
      this.openMode('list');
    });
    ipcMain.handle('live:subagents:back', (event) => {
      if (event.sender !== this.window?.webContents) return;
      this.selectedId = undefined;
      this.openMode('list');
    });
    ipcMain.on('live:subagents:close', (event) => {
      if (event.sender === this.window?.webContents) this.closePanel();
    });
    // 【補足】詳細表示要求。ID は長さ上限を設け、現在表示中の一覧（page）またはスナップショットに
    // 実在するタスクの場合のみ受け付ける。
    ipcMain.handle('live:subagents:detail', (event, id: unknown) => {
      if (event.sender !== this.window?.webContents)
        throw new Error('Untrusted subagent detail request');
      if (
        typeof id !== 'string' ||
        id.length > 128 ||
        !(this.page?.snapshot ?? this.snapshot)?.tasks.some(
          (task) => task.id === id,
        )
      )
        return;
      this.selectedId = id;
      this.openMode('detail');
    });
    // 【補足】操作要求（一覧／停止／権限応答）。parseSubagentsControlRequest() で形式を検証してから
    // control() に渡す。エラーは例外ではなく { type: 'error', code } の値で返す。
    ipcMain.handle(
      'live:subagents:control',
      (event, instanceId: unknown, value: unknown) => {
        if (event.sender !== this.window?.webContents)
          return { type: 'error', code: 'invalid_request' };
        const request = parseSubagentsControlRequest(value);
        if (!request) return { type: 'error', code: 'invalid_request' };
        return this.control(instanceId, request);
      },
    );
  }

  // 【補足】index.ts からの状態更新。処理の流れ:
  //   1. デーモンのインスタンスが変わったら選択・スナップショット・ページを破棄しパネルを閉じる
  //   2. 再接続直後、またはスナップショットの revision が変わったら一覧を再取得（refresh）する
  //   3. 切断中や操作不可なら進行中の一覧取得を無効化
  //   4. 固定表示でなく、未接続またはスナップショット無しならパネルを閉じる
  //   5. レンダラーへ状態を送信し、固定表示中または orb ホバー中なら表示する
  update(
    language: LiveLanguage,
    connected: boolean,
    snapshot?: SubagentsSnapshot,
    instanceId?: string,
    controlsAvailable = false,
  ): void {
    if (this.disposed) return;
    if (instanceId && this.instanceId !== instanceId) {
      this.selectedId = undefined;
      this.snapshot = undefined;
      this.instanceId = instanceId;
      this.closePanel();
      this.page = undefined;
    }
    const refresh =
      connected &&
      (!this.connected || this.snapshot?.revision !== snapshot?.revision);
    this.language = language;
    this.connected = connected;
    this.controlsAvailable =
      controlsAvailable && Boolean(this.options.requestControl);
    if (!connected || !this.controlsAvailable) this.invalidatePageRequest();
    if (snapshot) this.snapshot = snapshot;
    else if (connected) this.snapshot = undefined;
    if (!this.isPinned() && (!connected || !snapshot)) this.closePanel();
    this.publish();
    if (this.isPinned() || this.orbHovered) this.show();
    if (refresh) void this.refreshPage();
  }

  // 【補足】テーマ変更。ウィンドウ背景色（描画前のちらつき防止用）も合わせて切り替える。
  setTheme(theme: LiveTheme, appearance: ResolvedTheme): void {
    if (this.theme === theme && this.appearance === appearance) return;
    this.theme = theme;
    this.appearance = appearance;
    if (this.window && !this.window.isDestroyed())
      this.window.setBackgroundColor(
        appearance === 'dark' ? '#1b1b29' : '#f7f7fc',
      );
    this.publish();
  }

  setOrbHovered(hovered: boolean): void {
    this.orbHovered = hovered;
    if (hovered) this.show();
    this.noteHover();
  }

  setOrbKeyboardHeld(held: boolean): void {
    this.orbKeyboardHeld = held;
    this.noteHover();
    if (held) this.show();
  }

  // 【補足】setBlocked: 設定パネル表示中（index.ts の 'live:settings-open'）はピーク表示を閉じる。
  // setDragging: orb のドラッグ中はピーク表示を閉じる。dismissPeek: レイアウト変更時などに閉じる。
  // いずれも固定表示（list/detail）中のパネルには影響しない。
  setBlocked(blocked: boolean): void {
    this.blocked = blocked;
    if (blocked && !this.isPinned()) this.closePanel();
  }
  setDragging(dragging: boolean): void {
    this.dragging = dragging;
    if (dragging && !this.isPinned()) this.closePanel();
  }
  dismissPeek(): void {
    if (!this.isPinned()) this.closePanel();
  }

  // 【補足】ディスプレイ構成の変更時（index.ts の clampOverlayToDisplays() から）。ピーク表示は閉じ、
  // 固定表示中は現在位置・サイズのまま、所属ディスプレイの作業領域内に収め直す。
  displaysChanged(): void {
    if (!this.isPinned()) {
      this.closePanel();
      return;
    }
    if (this.window && !this.window.isDestroyed()) {
      const bounds = this.window.getBounds();
      this.window.setBounds(
        fitSubagentsBounds(
          bounds,
          bounds,
          screen.getDisplayMatching(bounds).workArea,
        ),
        false,
      );
    }
  }

  // 【補足】アプリ終了時（index.ts の 'before-quit'）に呼ばれる。ウィンドウを破棄し、
  // コンストラクタで登録した IPC ハンドラ／リスナーをすべて解除する（二重登録エラーやリーク防止）。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.invalidatePageRequest();
    this.stopCursorWatch();
    this.window?.destroy();
    for (const channel of [
      'live:subagents:get-state',
      'live:subagents:expand',
      'live:subagents:back',
      'live:subagents:detail',
      'live:subagents:control',
    ])
      ipcMain.removeHandler(channel);
    for (const channel of [
      'live:subagents:hover',
      'live:subagents:keyboard',
      'live:subagents:close',
    ])
      ipcMain.removeAllListeners(channel);
  }

  private isPinned(): boolean {
    return this.mode !== 'summary';
  }
  private isKeyboardHeld(): boolean {
    return this.orbKeyboardHeld || this.sideKeyboardHeld;
  }
  // 【補足】レンダラーへ渡す状態オブジェクトを組み立てる。`...(cond ? { key } : {})` は
  // 値があるときだけプロパティを含める TypeScript/JS の定番イディオム（undefined のキーを作らない）。
  private stateFor(sender: Electron.WebContents): SubagentsWindowState {
    if (sender !== this.window?.webContents)
      throw new Error('Untrusted subagent window');
    return {
      language: this.language,
      theme: this.theme,
      resolvedTheme: this.appearance,
      connected: this.connected,
      mode: this.mode,
      ...(this.snapshot ? { snapshot: this.snapshot } : {}),
      ...(this.selectedId ? { selectedId: this.selectedId } : {}),
      ...(this.instanceId ? { instanceId: this.instanceId } : {}),
      controlsAvailable: this.controlsAvailable,
      ...(this.page ? { page: this.page } : {}),
      loading: Boolean(this.refreshTask),
      ...(this.pageError ? { pageError: this.pageError } : {}),
    };
  }
  // 【補足】固定表示（list / detail）に切り替える。既に固定表示中なら位置を維持してサイズだけ合わせ、
  // ピークからの展開なら orb の隣に配置し直す。カーソル監視を止め、フォーカスを与え、一覧を取り直す。
  private openMode(mode: 'list' | 'detail'): void {
    if (this.disposed || !this.window || this.window.isDestroyed()) return;
    const preservePosition = this.isPinned();
    this.mode = mode;
    this.stopCursorWatch();
    this.place(preservePosition);
    this.publish();
    this.window.show();
    this.window.focus();
    this.invalidatePageRequest();
    void this.refreshPage();
  }

  // 【補足】レンダラーからの操作要求を処理する。検証の順序:
  //   1. instanceId が現在の接続先と一致しなければ 'stale_instance'（古い画面からの要求）
  //   2. 未接続・破棄済みなら 'unavailable'、操作機能が無ければ 'unsupported'
  //   3. 固定表示中でなければ 'unavailable'（ピーク表示からは操作させない）
  // 'list' はページ位置を更新して refreshPage() を待ち、その結果を返す。
  // それ以外（stop / permission）はデーモンへ転送し、完了後に一覧を非同期で取り直す。
  // await の前後で instanceId を再確認しているのは、待機中に再接続されて別デーモンになり得るため。
  private async control(
    instanceId: unknown,
    request: SubagentsControlRequest,
  ): Promise<SubagentsControlResult> {
    if (typeof instanceId !== 'string' || instanceId !== this.instanceId)
      return { type: 'error', code: 'stale_instance' };
    if (!this.connected || this.disposed)
      return { type: 'error', code: 'unavailable' };
    if (!this.controlsAvailable || !this.options.requestControl)
      return { type: 'error', code: 'unsupported' };
    if (!this.isPinned()) return { type: 'error', code: 'unavailable' };
    if (request.action === 'list') {
      this.pageOffset = request.offset ?? 0;
      this.invalidatePageRequest();
      await this.refreshPage();
      if (instanceId !== this.instanceId)
        return { type: 'error', code: 'stale_instance' };
      return this.pageError || !this.page
        ? { type: 'error', code: this.pageError ?? 'unavailable' }
        : { type: 'page', page: this.page };
    }
    let result: SubagentsControlResult;
    try {
      result = await this.options.requestControl(request, instanceId);
    } catch {
      result = { type: 'error', code: 'action_failed' };
    }
    if (instanceId !== this.instanceId)
      return { type: 'error', code: 'stale_instance' };
    void this.refreshPage();
    return result;
  }

  // 【補足】進行中の一覧取得を論理的にキャンセルする。Promise 自体は止められないので、
  // 世代番号を進めて、戻ってきた応答を refreshPage() 側で無視させる方式。
  private invalidatePageRequest(): void {
    this.pageGeneration++;
    this.refreshTask = undefined;
    this.refreshAgain = false;
  }

  // 【補足】デーモンから一覧ページを取得して page / pageError を更新する。
  // - 固定表示中・接続中・操作可能・instanceId ありの場合だけ実行
  // - 実行中に呼ばれたら refreshAgain を立てて同じ Promise を返す（多重リクエストの抑止＝合流）
  // - 応答時に世代番号・instanceId が変わっていれば結果を破棄（古い応答で上書きしない）
  // - finally で loading 状態を解除して publish し、refreshAgain なら 1 回だけ再取得する
  // 開始時にも publish() するのは、レンダラーに loading 表示をさせるため。
  private refreshPage(): Promise<void> {
    if (
      this.disposed ||
      !this.isPinned() ||
      !this.connected ||
      !this.controlsAvailable ||
      !this.options.requestControl ||
      !this.instanceId
    )
      return Promise.resolve();
    if (this.refreshTask) {
      this.refreshAgain = true;
      return this.refreshTask;
    }
    const generation = this.pageGeneration;
    const instance = this.instanceId;
    const request: SubagentsControlRequest = {
      action: 'list',
      offset: this.pageOffset,
      ...(this.selectedId ? { selectedId: this.selectedId } : {}),
    };
    const task = this.options
      .requestControl(request, instance)
      .then((result) => {
        if (generation !== this.pageGeneration || instance !== this.instanceId)
          return;
        if (result.type === 'page') {
          this.page = result.page;
          this.pageOffset = result.page.offset;
          this.pageError = undefined;
        } else
          this.pageError =
            result.type === 'error' ? result.code : 'action_failed';
      })
      .catch(() => {
        if (generation === this.pageGeneration) this.pageError = 'unavailable';
      })
      .finally(() => {
        if (generation !== this.pageGeneration) return;
        this.refreshTask = undefined;
        this.publish();
        if (this.refreshAgain) {
          this.refreshAgain = false;
          void this.refreshPage();
        }
      });
    this.refreshTask = task;
    this.publish();
    return task;
  }
  // 【補足】サブエージェント窓を生成する。セキュリティ設定:
  //   contextIsolation: true / nodeIntegration: false / sandbox: true で、レンダラーから Node.js API を
  //   直接触れないようにし、preload（subagents-preload.cjs）経由の限定 API だけを公開する。
  //   新規ウィンドウ（window.open）とページ遷移（will-navigate）は禁止。
  // 全ワークスペース・フルスクリーン上でも最前面に浮かぶ 'floating' レベル。Escape キーで閉じる。
  // フォーカスを失ったら（blur）窓側のホバー／キー保持状態を解除する。
  // 'did-finish-load' 時点で表示条件を満たしていれば、フォーカスを奪わずに（showInactive）表示する。
  private createWindow(): BrowserWindow {
    const window = new BrowserWindow({
      width: 132,
      height: 62,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: this.appearance === 'dark' ? '#1b1b29' : '#f7f7fc',
      title: 'Subagents',
      webPreferences: {
        preload: join(this.options.baseDirectory, 'subagents-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    window.setAlwaysOnTop(true, 'floating');
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this.closePanel();
      }
    });
    window.on('blur', () => {
      this.sideKeyboardHeld = false;
      this.sideHovered = false;
      this.noteHover();
    });
    window.on('closed', () => {
      if (this.window === window) this.window = undefined;
    });
    window.webContents.on('did-finish-load', () => {
      if (this.disposed || window.isDestroyed()) return;
      if (
        this.isPinned() ||
        ((this.orbHovered || this.sideHovered || this.isKeyboardHeld()) &&
          !this.blocked &&
          !this.dragging &&
          this.connected)
      ) {
        this.place();
        this.publish();
        window.showInactive();
        this.watchCursor();
      }
    });
    void window
      .loadFile(join(this.options.baseDirectory, 'renderer', 'subagents.html'))
      .catch(() => {
        if (!window.isDestroyed()) window.close();
      });
    return window;
  }
  // 【補足】ピーク（または固定）表示を出す。スナップショットが無い、orb が見えていない、
  // ピーク表示で未接続・ブロック中・ドラッグ中なら何もしない。窓が無ければ遅延生成し、
  // ロード中なら 'did-finish-load' ハンドラ側で表示されるので待つ。表示後はカーソル監視を開始する。
  private show(): void {
    if (
      this.disposed ||
      !this.snapshot ||
      (!this.isPinned() &&
        (!this.connected || this.blocked || this.dragging)) ||
      !this.options.anchor()
    )
      return;
    if (!this.window || this.window.isDestroyed())
      this.window = this.createWindow();
    if (this.window.webContents.isLoadingMainFrame()) return;
    if (!this.window.isVisible()) {
      this.place();
      this.publish();
      this.window.showInactive();
    }
    this.watchCursor();
  }
  // 【補足】窓の位置とサイズを決める。preservePosition=true なら現在位置を維持して作業領域内に収め、
  // false なら subagentsSidecarBounds() で orb の隣に配置し、選んだ方向を side に記憶する。
  private place(preservePosition = false): void {
    const anchor = this.options.anchor();
    if (!anchor || !this.window || this.window.isDestroyed()) return;
    const size =
      this.mode === 'summary'
        ? { width: 132, height: 62 }
        : { width: 330, height: 430 };
    if (preservePosition) {
      const bounds = this.window.getBounds();
      this.window.setBounds(
        fitSubagentsBounds(
          bounds,
          size,
          screen.getDisplayMatching(bounds).workArea,
        ),
        false,
      );
      return;
    }
    const result = subagentsSidecarBounds(
      anchor,
      size,
      screen.getDisplayMatching(anchor).workArea,
      this.side,
    );
    this.side = result.side;
    this.window.setBounds(result.bounds, false);
  }
  // 【補足】パネルを閉じて summary モードの初期状態に戻す（ページ・選択・方向・ホバー状態をリセット）。
  // ウィンドウは破棄せず hide するだけなので、次回は再ロードなしで素早く表示できる。
  // `a = b = c = false` は右結合の連鎖代入で、4 つのフラグをまとめて false にしている。
  private closePanel(): void {
    this.invalidatePageRequest();
    this.pageOffset = 0;
    this.page = undefined;
    this.pageError = undefined;
    this.stopCursorWatch();
    this.mode = 'summary';
    this.selectedId = undefined;
    this.side = undefined;
    this.orbHovered =
      this.sideHovered =
      this.orbKeyboardHeld =
      this.sideKeyboardHeld =
        false;
    this.outsideSince = undefined;
    if (this.window && !this.window.isDestroyed()) this.window.hide();
  }
  // 【補足】現在の状態を 'live:subagents:state' でレンダラーへ push する（preload の onState が受信）。
  private publish(): void {
    if (
      this.window &&
      !this.window.isDestroyed() &&
      !this.window.webContents.isDestroyed()
    )
      this.window.webContents.send(
        'live:subagents:state',
        this.stateFor(this.window.webContents),
      );
  }
  private noteHover(): void {
    if (this.orbHovered || this.sideHovered || this.isKeyboardHeld())
      this.outsideSince = undefined;
    this.watchCursor();
  }
  private stopCursorWatch(): void {
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    this.cursorTimer = undefined;
  }
  // 【補足】summary（ピーク）表示中のみ、100ms ごとにカーソル位置をポーリングする。
  // Electron は「ウィンドウ外へのマウス移動」を確実には通知しないため、ポーリングで判定している【推測】。
  // カーソルが hoverRegions（orb 周辺）・この窓の内側にある、またはキーボード操作中なら継続。
  // それ以外の状態が 1 秒（1000ms）続いたらパネルを閉じる。setTimeout を再帰的に張り直す方式で、
  // unref?.() によりこのタイマーがプロセス終了を妨げないようにしている。
  private watchCursor(): void {
    if (
      this.cursorTimer ||
      this.disposed ||
      this.isPinned() ||
      !this.window?.isVisible()
    )
      return;
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = undefined;
      if (this.disposed || this.isPinned() || !this.window?.isVisible()) return;
      const point = screen.getCursorScreenPoint();
      const contains = (r: DisplayWorkArea | undefined) =>
        Boolean(
          r &&
            point.x >= r.x &&
            point.x <= r.x + r.width &&
            point.y >= r.y &&
            point.y <= r.y + r.height,
        );
      if (
        (this.options.hoverRegions?.() ?? [this.options.anchor()]).some(
          contains,
        ) ||
        contains(this.window.getBounds()) ||
        this.isKeyboardHeld()
      )
        this.outsideSince = undefined;
      else {
        this.orbHovered = this.sideHovered = false;
        this.outsideSince ??= Date.now();
        if (Date.now() - this.outsideSince >= 1000) {
          this.closePanel();
          return;
        }
      }
      this.watchCursor();
    }, 100);
    this.cursorTimer.unref?.();
  }
}
