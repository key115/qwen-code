// 【補足】このファイルの役割: 設定パネル内の「メモリ」セクション（MemoryPanel）。Qwen Live の長期メモリ
// （会話内容を記憶するライブラリ）について、有効化・映像メモリの有効化・ライブラリの選択/作成/改名・
// メモリ用モデル名の設定を行う UI。src/renderer/settings-panel.ts の SettingsPanel が生成して update() を中継する。
// 操作は api.memoryAction() → IPC 'live:memory-action' → メイン（src/main/index.ts）が parseMemoryAction で検証し
// デーモンへ転送、更新後の MemoryState が戻り値として返る。テストは src/main/__tests__/memory-panel.test.ts。
import type { HostPublicState, LiveHostApi } from '../shared/host-api.ts';
import type { MemoryAction, MemoryState } from '../shared/protocol.ts';
import { parseMemoryAction } from '../shared/protocol.ts';
import {
  liveText,
  displayLiveMessage,
  type LiveMessageKey,
} from '@qwen-code/qwen-live/i18n';
import { uiText, uiLabel, localizeUi } from './ui-text.ts';

// 【補足】control(): 多言語化済みラベルのボタンを作る。field(): ラベル文言＋入力要素を <label> で包んだ行を作る。
function control(label: LiveMessageKey, action: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  uiText(button, label);
  button.addEventListener('click', action);
  return button;
}

function field(label: LiveMessageKey, input: HTMLElement): HTMLLabelElement {
  const row = document.createElement('label');
  row.className = 'memory-field';
  const title = document.createElement('span');
  uiText(title, label);
  row.append(title, input);
  return row;
}

// 【補足】状態フィールド:
// - state / memory: 最新のホスト状態と、メモリ状態（操作応答で先に更新されることもある）
// - nameEdit: ライブラリ名の編集フォームの状態。ユニオン型で「新規作成」か「改名（対象 ID 付き）」か未編集かを表す
// - modelDirty: モデル名欄をユーザーが編集中か（編集中は状態更新で入力値を上書きしない）
// - busy / error: 操作実行中フラグと直近のエラー文言
// - libraryOptions: ライブラリ一覧の JSON 文字列。変化したときだけ <option> を作り直すための比較キー
export class MemoryPanel {
  readonly element = document.createElement('section');
  private readonly enabled = document.createElement('input');
  private readonly visualEnabled = document.createElement('input');
  private readonly library = document.createElement('select');
  private readonly create = control('ui.memoryNew', () =>
    this.editName('create'),
  );
  private readonly rename = control('ui.memoryRename', () =>
    this.editName('rename'),
  );
  private readonly nameForm = document.createElement('form');
  private readonly nameInput = document.createElement('input');
  private readonly nameLabel = document.createElement('label');
  private readonly saveName = control('ui.save', () => void this.submitName());
  private readonly cancelName = control('ui.cancel', () =>
    this.cancelNameEdit(),
  );
  private readonly modelForm = document.createElement('form');
  private readonly model = document.createElement('input');
  private readonly saveModel = control(
    'ui.saveModel',
    () => void this.submitModel(),
  );
  private readonly notice = document.createElement('p');
  private readonly status = document.createElement('p');
  private state: HostPublicState | undefined;
  private memory: MemoryState | undefined;
  private nameEdit:
    | { action: 'create' }
    | { action: 'rename'; libraryId: string }
    | undefined;
  private modelDirty = false;
  private busy = false;
  private error = '';
  private libraryOptions = '';

  // 【補足】DOM を組み立て、チェックボックス・選択・フォーム送信のイベントを runAction / submit* に結びつける。
  // フォームの submit では preventDefault() でページ遷移（既定のフォーム送信）を止めている。
  constructor(private readonly api: Pick<LiveHostApi, 'memoryAction'>) {
    this.element.hidden = true;
    this.element.className = 'memory-settings';
    this.element.dataset.liveInteractive = '';
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-labelledby', 'memory-panel-title');

    const header = document.createElement('header');
    const title = document.createElement('strong');
    title.id = 'memory-panel-title';
    uiText(title, 'ui.memory');
    header.append(title);

    const body = document.createElement('div');
    body.className = 'memory-panel-body';
    this.enabled.type = this.visualEnabled.type = 'checkbox';
    this.enabled.addEventListener('change', () => {
      void this.runAction({
        action: 'set_enabled',
        enabled: this.enabled.checked,
      });
    });
    this.visualEnabled.addEventListener('change', () => {
      void this.runAction({
        action: 'set_visual_enabled',
        enabled: this.visualEnabled.checked,
      });
    });
    const enabledRow = field('ui.memoryEnable', this.enabled);
    const visualRow = field('ui.memoryVisual', this.visualEnabled);
    enabledRow.classList.add('memory-toggle');
    visualRow.classList.add('memory-toggle');
    const visualHint = document.createElement('p');
    visualHint.className = 'memory-hint';
    uiText(visualHint, 'ui.memoryVisualHint');

    uiLabel(this.library, 'ui.memoryLibrary');
    this.library.addEventListener('change', () => {
      void this.runAction({ action: 'select', libraryId: this.library.value });
    });
    const libraryActions = document.createElement('div');
    libraryActions.className = 'memory-actions';
    libraryActions.append(this.create, this.rename);

    this.nameInput.type = 'text';
    this.nameInput.maxLength = 160;
    this.nameInput.autocomplete = 'off';
    this.nameInput.id = 'memory-library-name';
    this.nameLabel.htmlFor = this.nameInput.id;
    this.nameInput.addEventListener('input', () => this.render());
    this.nameForm.className = 'memory-name-form';
    this.nameForm.hidden = true;
    const nameActions = document.createElement('div');
    nameActions.className = 'memory-actions';
    nameActions.append(this.saveName, this.cancelName);
    this.nameForm.append(this.nameLabel, this.nameInput, nameActions);
    this.nameForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submitName();
    });

    this.model.type = 'text';
    this.model.maxLength = 256;
    this.model.autocomplete = 'off';
    this.model.spellcheck = false;
    uiLabel(this.model, 'ui.memoryModel');
    this.model.addEventListener('input', () => {
      this.modelDirty = true;
      this.render();
    });
    this.modelForm.className = 'memory-model-form';
    this.modelForm.append(field('ui.memoryModel', this.model), this.saveModel);
    this.modelForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submitModel();
    });
    this.notice.className = 'memory-hint';
    this.status.className = 'memory-status';
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    body.append(
      enabledRow,
      visualRow,
      visualHint,
      field('ui.memoryLibrary', this.library),
      libraryActions,
      this.nameForm,
      this.modelForm,
      this.notice,
      this.status,
    );
    this.element.append(header, body);
  }

  // 【補足】SettingsPanel.update() から呼ばれる。メモリ情報が無い（デーモン未対応など）ときはセクションごと隠す。
  update(state: HostPublicState): void {
    this.state = state;
    if (state.memory) this.memory = state.memory;
    this.element.hidden = !state.memory;
    this.render();
  }

  // 【補足】現在の状態から各コントロールの値と有効/無効を計算し直す。主なルール:
  // - 未接続・実行中は全操作不可。locked（変更不可状態）ではライブラリ切替・作成・モデル変更を禁止
  // - 映像メモリはメモリ本体が有効なときだけ切替可能
  // - 保存ボタンは parseMemoryAction（メインと同じ検証関数）が通る入力のときだけ有効にする
  // - ステータス欄: 未接続ヒント > 保存中 > エラー の順で表示
  private render(): void {
    const memory = this.memory;
    if (!memory) return;
    const language = this.state?.language ?? 'en';
    localizeUi(this.element, language);
    this.nameLabel.textContent = liveText(
      language,
      this.nameEdit?.action === 'create'
        ? 'ui.newLibraryName'
        : 'ui.renameLibrary',
    );
    const unavailable =
      this.state?.connection !== 'ready' || !this.state.memory;
    const disabled = this.busy || unavailable;
    this.enabled.checked = memory.enabled;
    this.enabled.disabled = disabled;
    this.visualEnabled.checked = memory.visualEnabled;
    this.visualEnabled.disabled = disabled || !memory.enabled;
    this.library.disabled = disabled || memory.locked || Boolean(this.nameEdit);
    this.create.disabled = disabled || memory.locked;
    this.rename.disabled =
      disabled ||
      !memory.libraries.some((library) => library.id === memory.libraryId);
    const options = JSON.stringify(memory.libraries);
    if (options !== this.libraryOptions) {
      this.libraryOptions = options;
      this.library.replaceChildren();
      for (const item of memory.libraries) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.name;
        this.library.append(option);
      }
    }
    this.library.value = memory.libraryId;
    this.nameForm.hidden = !this.nameEdit;
    const nameLocked = this.nameEdit?.action === 'create' && memory.locked;
    this.nameInput.disabled = disabled || nameLocked;
    this.cancelName.disabled = this.busy;
    this.saveName.disabled =
      disabled ||
      nameLocked ||
      !parseMemoryAction({ ...this.nameEdit, name: this.nameInput.value });
    if (!this.modelDirty) this.model.value = memory.model;
    this.model.disabled = disabled || memory.locked;
    this.saveModel.disabled =
      disabled ||
      memory.locked ||
      this.model.value.trim() === memory.model ||
      !parseMemoryAction({ action: 'set_model', model: this.model.value });
    this.notice.textContent = memory.locked
      ? liveText(language, 'ui.memoryLockedHint')
      : liveText(language, 'ui.memorySavedHint');
    this.status.textContent = unavailable
      ? liveText(language, 'ui.memoryConnectHint')
      : this.busy
        ? liveText(language, 'ui.saving')
        : displayLiveMessage(language, this.error || memory.error || '');
    this.status.classList.toggle(
      'error',
      !this.busy && Boolean(this.error || memory.error),
    );
  }

  // 【補足】名前編集フォームを開く。改名なら現在のライブラリ名を初期値に入れ、入力欄にフォーカスして全選択する。
  private editName(action: 'create' | 'rename'): void {
    if (!this.memory || this.busy) return;
    const current = this.memory.libraries.find(
      (library) => library.id === this.memory?.libraryId,
    );
    if (action === 'rename' && !current) return;
    this.nameEdit =
      action === 'create'
        ? { action }
        : { action, libraryId: this.memory.libraryId };
    this.nameInput.value = action === 'rename' ? (current?.name ?? '') : '';
    this.error = '';
    this.render();
    this.nameInput.focus();
    this.nameInput.select();
  }

  private cancelNameEdit(): void {
    this.nameEdit = undefined;
    this.render();
  }

  // 【補足】nameEdit（{action:'create'} など）に入力名を合成して MemoryAction を作り、成功したらフォームを閉じる。
  private async submitName(): Promise<void> {
    const action = parseMemoryAction({
      ...this.nameEdit,
      name: this.nameInput.value,
    });
    if (!action || this.saveName.disabled) return;
    if (await this.runAction(action)) this.cancelNameEdit();
  }

  private async submitModel(): Promise<void> {
    const action = parseMemoryAction({
      action: 'set_model',
      model: this.model.value,
    });
    if (!action || this.saveModel.disabled) return;
    if (await this.runAction(action)) {
      this.modelDirty = false;
      this.render();
    }
  }

  // 【補足】メモリ操作の共通実行。接続済みかつ未実行時のみ送信し、応答の MemoryState で表示を更新する。
  // 戻り値 true/false で成功を呼び出し元へ伝える（フォームを閉じるか判断するため）。
  private async runAction(action: MemoryAction): Promise<boolean> {
    if (this.busy || this.state?.connection !== 'ready') return false;
    this.busy = true;
    this.error = '';
    this.render();
    try {
      this.memory = await this.api.memoryAction(action);
      return true;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      this.busy = false;
      this.render();
    }
  }
}
