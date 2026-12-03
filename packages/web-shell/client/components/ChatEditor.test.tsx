// @vitest-environment jsdom

// 【補足】このファイルの役割: Web Shell のチャット入力欄コンポーネント ChatEditor（./ChatEditor.tsx）の
// 単体テスト。jsdom（ブラウザ DOM のエミュレーション）上で React 19 の createRoot で実際に描画し、
// ツールバー（承認モード / Plan / Workflow / モデル選択 / 推論レベル / コンテキスト使用量リング /
// Git ブランチ / ワークスペース）、＋メニュー（addMenu）、音声入力、添付カード、スラッシュメニュー、
// モバイル（タッチ）用コンポーザー、ファイルのドラッグ&ドロップ・アップロード可否判定などの UI 挙動を検証する。
// 【補足】テスト戦略: 入力状態と送信ロジックの中核 ../hooks/useComposerCore.ts の useComposerCore() は
// vi.mock で丸ごと差し替え、テストごとに composerCoreState / mockComposerCoreState（下で定義）の値を書き換えて
// 「コア側がこういう状態を返したら UI はどう描画・反応するか」だけを見る（エディタ本体 CodeMirror は動かさない）。
// daemon（バックエンドプロセス）との通信部分も vi.mock でスタブ化しているため、ネットワークは一切使わない。
// 【補足】実行方法: cd packages/web-shell && npx vitest run client/components/ChatEditor.test.tsx
import {
  act,
  createRef,
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ComponentProps,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonWorkspaceGitStatus,
  ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WebShellCustomizationProvider,
  type ComposerTagClickHandler,
  type ComposerTagRenderer,
  type WebShellComposerTag,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type {
  MobileComposerBackend,
  SlashMenuState,
} from '../hooks/useComposerCore';
import type { AtMentionWorkspaceActions } from '../hooks/useAtMentionSources';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import { ChatEditor, type ComposerToolbarAction } from './ChatEditor';
import type { ComposerIntegrations } from './composer/composer-integrations';
import styles from './ChatEditor.module.css';
import type { VoiceButtonHandle } from '../voice/VoiceButton';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import { WebShellPortalRootContext } from '../portalRoot';
import { PASTE_TITLE_MAX_CHARS } from '../utils/largePaste';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerMount,
} from '../model-picker';

// 【補足】React の act() を「テスト環境で使っている」と React に知らせるグローバルフラグ。
// これを立てないと act() 呼び出しごとに「act 環境ではない」という警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom は scrollIntoView を実装していないため、メニュー項目のスクロール処理で例外にならないよう空関数で差し替える。
Element.prototype.scrollIntoView = vi.fn();

// 【補足】vi.hoisted(): vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// ファクトリ内から参照する変数も vi.hoisted() で同じタイミングに作っておく必要がある（AGENTS.md の Test gotchas 参照）。
// mockComposerCoreState はモック版 useComposerCore() が返す「添付・タグ」系の状態。renderChatEditor() の
// composerTags / pastedImages / pastedFiles 引数でテストごとに上書きされ、afterEach で空に戻る。
const mockComposerCoreState = vi.hoisted(() => ({
  composerTags: [] as WebShellComposerTag[],
  pastedImages: [] as Array<{ data: string; media_type: string }>,
  pastedFiles: [] as Array<{
    name: string;
    media_type: string;
    text: string;
    size?: number;
  }>,
  removeTopTag: vi.fn(),
}));

// Mock useWorkspace for workspace-aware composer helpers without a real provider.
// ワークスペース対応のコンポーザー補助機能のために、本物の Provider なしで useWorkspace をモックする。
// 【補足】daemon-react-sdk の useWorkspace() は daemon への接続クライアントを返すフック。ここでは Git 状態取得
// （workspaceGit）・ブランチ一覧・checkout/push/pull 等をすべて固定値を返す vi.fn() に置き換え、通信を発生させない。
// 一方 useOptionalWorkspace() は呼ばれたら例外を投げるようにしている。コンポーザーは daemon のフックを直接読まず、
// 中立的な useOptionalComposerWorkspace()（次の vi.mock）経由で参照する設計なので、その境界が崩れたらテストが落ちて気付ける。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: {
        workspaceGitBranches: vi.fn().mockResolvedValue({
          v: 1,
          local: [],
          remote: [],
          tags: [],
          recent: [],
          head: 'main',
          detached: false,
        }),
        workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
        workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
        workspaceGitPush: vi
          .fn()
          .mockResolvedValue({ success: true, output: '' }),
        workspaceGitPull: vi
          .fn()
          .mockResolvedValue({ success: true, output: '' }),
        workspaceByCwd: () => ({
          workspaceGit: vi.fn().mockResolvedValue({
            v: 2,
            branch: 'main',
            detached: false,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            hasUpstream: false,
            ahead: 0,
            behind: 0,
            stashCount: 0,
            operation: null,
            computedAt: 0,
          }),
          workspaceGitBranches: vi.fn().mockResolvedValue({
            v: 1,
            local: [],
            remote: [],
            tags: [],
            recent: [],
            head: 'main',
            detached: false,
          }),
          workspaceGitCheckout: vi.fn().mockResolvedValue(undefined),
          workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
          workspaceGitPush: vi
            .fn()
            .mockResolvedValue({ success: true, output: '' }),
          workspaceGitPull: vi
            .fn()
            .mockResolvedValue({ success: true, output: '' }),
          listWorkspaceSessions: vi.fn().mockResolvedValue([]),
        }),
      },
      capabilities: { features: [] },
    }),
    useOptionalWorkspace: () => {
      throw new Error('composer must not read the daemon workspace hook');
    },
  };
});

// 【補足】コンポーザー用の中立フック useOptionalComposerWorkspace() を、テストから制御できる
// uploadWorkspaceState.current（下で定義）を返すように差し替える。ファイルアップロード可否の判定に使われる。
vi.mock('../hooks/useComposerWorkspace.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useComposerWorkspace.js')>();
  return {
    ...actual,
    useOptionalComposerWorkspace: () => uploadWorkspaceState.current,
  };
});

// 【補足】モック版 useComposerCore() が返す値・関数の「つまみ」をまとめたオブジェクト。
// テストは例えば composerCoreState.hasContent = true（入力あり）や slashMenu = {...}（スラッシュメニュー表示中）を
// 代入してから描画し、UI の反応や、focus / submitText / insertText などの vi.fn() が呼ばれたかを検証する。
// mobileComposer に値を入れるとタッチ端末用の textarea バックエンドが有効になった状態を再現できる（touchComposer() 参照）。
// 値はファイル共通の afterEach でリセットされる。
const composerCoreState = vi.hoisted(() => ({
  viewRef: { current: null } as { current: unknown },
  workspaceActionsRef: { current: undefined } as {
    current: AtMentionWorkspaceActions | undefined;
  },
  getText: vi.fn(() => ''),
  setText: vi.fn(),
  insertText: vi.fn(),
  pressEditingKey: vi.fn(),
  setComposing: vi.fn(),
  resetVerticalColumn: vi.fn(),
  expandPastedText: vi.fn(),
  slashMenu: null as SlashMenuState | null,
  focus: vi.fn(),
  closeSlashMenu: vi.fn(),
  acceptSlashCompletion: vi.fn(),
  mobileComposer: null as unknown,
  followupState: { isVisible: false, suggestion: '' } as {
    isVisible: boolean;
    suggestion: string;
  },
  onAcceptFollowup: vi.fn(),
  onDismissFollowup: vi.fn(),
  searchMode: false,
  openHistorySearch: vi.fn(),
  imageDropCapture: vi.fn(),
  ingestFiles: vi.fn(),
  clearImageDragState: vi.fn(),
  addTags: vi.fn(),
  imageDragActive: false,
  hasContent: false,
  pendingImageBatchCount: 0,
  shellMode: false,
  setShellMode: vi.fn(),
  toggleShellMode: vi.fn(),
  submitText: vi.fn(),
  submitPreparing: false,
  submitBlocked: false,
  onFileUploadRequest: undefined as
    | ((targetDir: string, restoreQuery?: () => void) => void)
    | undefined,
  workspaceUploadBusy: false,
}));

// Controllable `useOptionalComposerWorkspace()` value for file-upload gating
// tests, supplied through the neutral hook mock above. The daemon-barrel
// `useOptionalWorkspace` entry throws, so re-coupling the composer to the
// daemon hook reddens this suite instead of passing silently.
// Defaults to undefined (upload disabled) so existing tests are unaffected.
//
// 日本語
// ファイルアップロード可否（gating）のテスト用に、制御可能な `useOptionalComposerWorkspace()` の値を用意する。
// 値は上の中立フックのモック経由で供給する。daemon 側バレル（barrel: まとめて再エクスポートする index）の
// `useOptionalWorkspace` は例外を投げるので、もしコンポーザーが再び daemon のフックに依存するよう変更されたら、
// このスイートは黙って通るのではなく失敗（赤）になる。
// 既定値は undefined（アップロード無効）なので、既存のテストには影響しない。
// 【補足】features に 'workspace_file_upload' 等の機能フラグ（capability）を入れると、daemon がその機能を
// 提供していると見なされる。trusted は「信頼済みワークスペース」かどうかで、未信頼ならアップロードは無効になる。
const uploadWorkspaceState = vi.hoisted(() => ({
  current: undefined as
    | {
        client: {
          uploadWorkspaceFile: ReturnType<typeof vi.fn>;
          workspaceByCwd?: (cwd: string) => {
            uploadWorkspaceFile: ReturnType<typeof vi.fn>;
          };
        };
        capabilities: {
          features: string[];
          limits?: { maxWorkspaceFileUploadBytes: number };
          workspaces?: Array<{
            cwd: string;
            primary: boolean;
            trusted: boolean;
          }>;
        };
      }
    | undefined,
}));

// 【補足】テスト用の音声入力ボタン（TestVoiceButton）が受け取った onActiveChange（録音中かどうかの通知コールバック）と、
// 録音内容を確定して文字列を返す flush() を保持する。テストから onActiveChange(true) を呼んで「録音中」を再現する。
const voiceButtonState = vi.hoisted(() => ({
  onActiveChange: undefined as ((active: boolean) => void) | undefined,
  flush: vi.fn(async () => ''),
}));

// 【補足】jsdom には window.matchMedia（メディアクエリ判定 API）が無いため、常に matches: false を返すスタブを入れる。
// つまり既定では「タッチ端末でもない・狭い画面でもない」デスクトップ環境として描画される。
// タッチ端末を再現したいテストは vi.mocked(window.matchMedia).mockImplementation(...) で一時的に上書きする。
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })),
});

// 【補足】ChatEditor が useComposerCore() に渡した options（disabled、onFileUploadRequest など）を記録する。
// 「ChatEditor がコアにどんな設定を渡したか」を検証したいテストが参照する。
const latestComposerCoreOptions = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

// 【補足】useComposerCore() 本体のモック。本物は CodeMirror エディタ・送信・履歴検索・スラッシュ/@ 補完などを
// まとめて管理する巨大なフックだが、ここでは ChatEditor が描画に必要とする戻り値の「形」だけを用意し、
// 中身は composerCoreState / mockComposerCoreState から読む。canSubmit（送信可能か）や submitBlocked は、
// 本物と同様に disabled・アップロード中（workspaceUploadBusy）・入力有無から計算している。
vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const React = await import('react');
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: (
      options?: Record<string, unknown> & {
        onFileUploadRequest?: (
          targetDir: string,
          restoreQuery?: () => void,
        ) => void;
        workspaceUploadBusy?: boolean;
      },
    ) => {
      latestComposerCoreOptions.current = options ?? null;
      composerCoreState.onFileUploadRequest = options?.onFileUploadRequest;
      composerCoreState.workspaceUploadBusy =
        options?.workspaceUploadBusy ?? false;
      return {
        containerRef: React.createRef<HTMLDivElement>(),
        viewRef: composerCoreState.viewRef,
        workspaceActionsRef: composerCoreState.workspaceActionsRef,
        mobileComposer: composerCoreState.mobileComposer,
        focus: composerCoreState.focus,
        submitText: composerCoreState.submitText,
        clearText: vi.fn(),
        getText: composerCoreState.getText,
        hasInput: vi.fn(() => false),
        hasAttachments:
          mockComposerCoreState.pastedImages.length > 0 ||
          mockComposerCoreState.pastedFiles.length > 0 ||
          mockComposerCoreState.composerTags.length > 0,
        hasContent: composerCoreState.hasContent,
        canSubmit:
          !composerCoreState.submitBlocked &&
          !options?.disabled &&
          !options?.workspaceUploadBusy &&
          composerCoreState.hasContent,
        submitBlocked:
          composerCoreState.submitBlocked ||
          Boolean(options?.disabled) ||
          Boolean(options?.workspaceUploadBusy),
        submitPreparing: composerCoreState.submitPreparing,
        pendingImageBatchCount: composerCoreState.pendingImageBatchCount,
        imageDragActive: composerCoreState.imageDragActive,
        clearImageDragState: composerCoreState.clearImageDragState,
        ingestFiles: composerCoreState.ingestFiles,
        imageTransferHandlers: {
          onDropCapture: composerCoreState.imageDropCapture,
        },
        handle: {
          focus: vi.fn(),
          insertText: vi.fn(),
          setText: vi.fn(),
          clear: vi.fn(),
          retryLast: vi.fn(),
          addTags: vi.fn(),
          removeInlineTags: vi.fn(),
          submit: vi.fn(),
          hasAttachments: () =>
            mockComposerCoreState.pastedImages.length > 0 ||
            mockComposerCoreState.pastedFiles.length > 0 ||
            mockComposerCoreState.composerTags.length > 0,
        },
        pastedImages: mockComposerCoreState.pastedImages,
        removeImage: vi.fn(),
        pastedFiles: mockComposerCoreState.pastedFiles,
        removeFile: vi.fn(),
        expandPastedText: composerCoreState.expandPastedText,
        composerTags: mockComposerCoreState.composerTags,
        removeTopTag: mockComposerCoreState.removeTopTag,
        addTags: composerCoreState.addTags,
        removeInlineTags: vi.fn(),
        insertText: composerCoreState.insertText,
        pressEditingKey: composerCoreState.pressEditingKey,
        setComposing: composerCoreState.setComposing,
        resetVerticalColumn: composerCoreState.resetVerticalColumn,
        setText: composerCoreState.setText,
        submit: vi.fn(),
        clear: vi.fn(),
        retryLast: vi.fn(),
        replaceEditorText: vi.fn(),
        shellMode: composerCoreState.shellMode,
        setShellMode: composerCoreState.setShellMode,
        toggleShellMode: composerCoreState.toggleShellMode,
        currentMode: 'default',
        sessionName: undefined,
        searchState: {
          searchMode: composerCoreState.searchMode,
          searchQuery: '',
          searchMatches: [],
          searchActiveIndex: 0,
          searchInputRef: React.createRef<HTMLInputElement>(),
          searchUiRef: React.createRef<HTMLDivElement>(),
          openHistorySearch: composerCoreState.openHistorySearch,
          closeSearch: vi.fn(),
          submitSearchMatch: vi.fn(),
          handleSearchKeyDown: vi.fn(),
          handleSearchInput: vi.fn(),
          handleSearchCompositionEnd: vi.fn(),
        },
        showShortcutHints: false,
        followupState: composerCoreState.followupState,
        disabled: Boolean(options?.disabled),
        onAcceptFollowup: composerCoreState.onAcceptFollowup,
        onDismissFollowup: composerCoreState.onDismissFollowup,
        slashMenu: composerCoreState.slashMenu,
        closeSlashMenu: composerCoreState.closeSlashMenu,
        selectSlashCompletion: vi.fn(),
        acceptSlashCompletion: composerCoreState.acceptSlashCompletion,
        atMenu: null,
        closeAtMenu: vi.fn(),
        selectAtCompletion: vi.fn(),
        acceptAtCompletion: vi.fn(),
        enterAtCategory: vi.fn(),
        backAtCategories: vi.fn(),
        updateAtSearch: vi.fn(),
        selectAtTab: vi.fn(),
      };
    },
  };
});

// 【補足】ここから下は ComposerIntegrations（ホストアプリが注入する差し込み部品）のテスト用実装。
// 本物の音声入力・ライブ音声・ブランチピッカーは重い依存を持つため、data-testid 付きの軽い代替部品で置き換え、
// 「描画されたか」「どの props を受け取ったか」だけを確認できるようにしている。
// liveVoiceState.supported は「ブラウザがライブ音声をサポートしているか」の疑似値。
const liveVoiceState = { supported: false };

const TestBranchPickerPopover: NonNullable<
  ComposerIntegrations['BranchPickerPopover']
> = ({ children, status }) => (
  <div
    data-testid="branch-picker"
    data-status-operation={status?.operation ?? undefined}
    data-status-unstaged={status?.unstaged ?? undefined}
  >
    {children}
  </div>
);

const TestVoiceButton = forwardRef<
  VoiceButtonHandle,
  ComponentProps<NonNullable<ComposerIntegrations['VoiceButton']>>
>(function TestVoiceButton({ onActiveChange }, ref) {
  voiceButtonState.onActiveChange = onActiveChange;
  useImperativeHandle(ref, () => ({ flush: voiceButtonState.flush }), []);
  return <span data-testid="voice-button" />;
});

const TestLiveVoiceButton: NonNullable<
  ComposerIntegrations['LiveVoiceButton']
> = ({ open, onSupportedChange }) => {
  const supported = liveVoiceState.supported;
  useEffect(() => {
    onSupportedChange?.(supported);
  }, [onSupportedChange, supported]);
  return <span data-testid="live-voice-button" data-open={open} />;
};

// 【補足】既定でテストに渡す部品一式。renderChatEditor() で composerIntegrations を明示しなければこれが使われる。
const TEST_COMPOSER_INTEGRATIONS: ComposerIntegrations = {
  BranchPickerPopover: TestBranchPickerPopover,
  VoiceButton: TestVoiceButton,
  LiveVoiceButton: TestLiveVoiceButton,
};

// 【補足】renderChatEditor() でマウントした React ルートと DOM ノードの一覧。afterEach でまとめてアンマウント・削除し、
// テスト間で DOM が残らないようにする。
const mounted: Array<{
  root: Root;
  container: HTMLDivElement;
  portalRoot: HTMLDivElement;
}> = [];

// 【補足】ファイル共通の後片付け。モックの状態（composerCoreState 等）を既定値に戻し、vi.fn() の呼び出し履歴をリセットし、
// マウントした React ツリーを破棄する。これが無いと前のテストの状態が次のテストに漏れて結果が順序依存になる。
// mockReset().mockReturnValue('') のように、リセット後に既定の戻り値を設定し直しているものもある。
afterEach(() => {
  composerCoreState.slashMenu = null;
  composerCoreState.viewRef.current = null;
  composerCoreState.getText.mockReset().mockReturnValue('');
  composerCoreState.setText.mockReset();
  composerCoreState.insertText.mockReset();
  composerCoreState.pressEditingKey.mockReset();
  composerCoreState.setComposing.mockReset();
  composerCoreState.resetVerticalColumn.mockReset();
  composerCoreState.expandPastedText.mockReset();
  composerCoreState.focus.mockReset();
  composerCoreState.closeSlashMenu.mockReset();
  composerCoreState.acceptSlashCompletion.mockReset();
  composerCoreState.mobileComposer = null;
  composerCoreState.followupState = { isVisible: false, suggestion: '' };
  composerCoreState.onAcceptFollowup.mockReset();
  composerCoreState.onDismissFollowup.mockReset();
  composerCoreState.searchMode = false;
  composerCoreState.openHistorySearch.mockReset();
  composerCoreState.imageDropCapture.mockReset();
  composerCoreState.ingestFiles.mockReset();
  composerCoreState.clearImageDragState.mockReset();
  composerCoreState.addTags.mockReset();
  composerCoreState.setShellMode.mockReset();
  composerCoreState.toggleShellMode.mockReset();
  composerCoreState.submitText.mockReset();
  composerCoreState.submitPreparing = false;
  composerCoreState.submitBlocked = false;
  composerCoreState.shellMode = false;
  composerCoreState.hasContent = false;
  composerCoreState.pendingImageBatchCount = 0;
  composerCoreState.workspaceActionsRef.current = undefined;
  composerCoreState.imageDragActive = false;
  composerCoreState.onFileUploadRequest = undefined;
  voiceButtonState.onActiveChange = undefined;
  voiceButtonState.flush.mockReset().mockResolvedValue('');
  liveVoiceState.supported = false;
  for (const { root, container, portalRoot } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portalRoot.remove();
  }
  mockComposerCoreState.composerTags = [];
  mockComposerCoreState.pastedImages = [];
  mockComposerCoreState.pastedFiles = [];
  mockComposerCoreState.removeTopTag.mockReset();
  latestComposerCoreOptions.current = null;
});

// 【補足】テスト用描画ヘルパーが受け付ける props の型。Pick<ComponentProps<typeof ChatEditor>, ...> は
// 「ChatEditor の props 型から指定キーだけを抜き出す」TypeScript のユーティリティ型（Java には無い型レベル操作）。
// それに加えて、モックの状態に流し込む composerTags 等のテスト専用項目を足している。
interface ChatEditorRenderProps
  extends Pick<
    ComponentProps<typeof ChatEditor>,
    | 'btwEnabled'
    | 'isPreparing'
    | 'contextChipPlacement'
    | 'gitContextControl'
    | 'standaloneTargetSupported'
    | 'onSelectStandaloneTarget'
    | 'workspaceSelectionDisabled'
    | 'workspaces'
    | 'onSelectWorkspace'
    | 'selectedWorkspaceCwd'
    | 'gitModeIntent'
    | 'onGitModeIntentChange'
    | 'contextUsageAlwaysVisible'
    | 'contextUsageControls'
    | 'onOpenContextUsage'
    | 'workflowMode'
    | 'workflowModeStatus'
    | 'workflowModePending'
    | 'onWorkflowModeChange'
    | 'modelPickerScope'
  > {
  composerTags?: WebShellComposerTag[];
  pastedImages?: Array<{ data: string; media_type: string }>;
  pastedFiles?: Array<{
    name: string;
    media_type: string;
    text?: string;
    size?: number;
  }>;
  gitBranch?: string;
  gitStatus?: DaemonWorkspaceGitStatus;
  workspaceName?: string;
  workspaceTitle?: string;
  visibleToolbarActions?: readonly ComposerToolbarAction[];
  renderComposerTagTooltip?: ComposerTagRenderer;
  onComposerTagClick?: ComposerTagClickHandler;
  currentMode?: string;
  availableModes?: ComponentProps<typeof ChatEditor>['availableModes'];
  planMode?: boolean;
  modeControlsDisabled?: boolean;
  planControlsDisabled?: boolean;
  onTogglePlan?: () => void;
  isRunning?: boolean;
  onSubmit?: ComponentProps<typeof ChatEditor>['onSubmit'];
  onCancel?: () => void;
  currentModel?: string;
  modelControlsDisabled?: boolean;
  modelRefresh?: ComponentProps<typeof ChatEditor>['modelRefresh'];
  availableModels?: Array<{ id: string; label?: string }>;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  sessionWorkflowEnabled?: boolean;
  onSelectMode?: (mode: string) => void;
  onSelectModel?: (model: string) => void;
  onAttachmentsChange?: (hasAttachments: boolean) => void;
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: {
    name: string;
    text?: string;
    workspacePath?: string;
  }) => void;
  tokenCount?: number;
  contextWindow?: number;
  contextUsageKnown?: boolean;
  onShowContextUsage?: () => void;
  contextUsageAlwaysVisible?: boolean;
  commands?: ComponentProps<typeof ChatEditor>['commands'];
  disabled?: boolean;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  workspaceFeaturesEnabled?: boolean;
  fileUploadTarget?: ComponentProps<typeof ChatEditor>['fileUploadTarget'];
  attachmentsEnabled?: boolean;
  sessionId?: string;
  customization?: WebShellCustomization;
  language?: WebShellLanguage;
  builtinAtProviders?: WebShellCustomization['builtinAtProviders'];
  atProviders?: WebShellCustomization['atProviders'];
  skills?: ComponentProps<typeof ChatEditor>['skills'];
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  reasoning?: DaemonReasoningControls;
  onSelectReasoningEffort?: (value: ReasoningSelection) => Promise<void> | void;
  composerIntegrations?: ComposerIntegrations;
}

// 【補足】既存の React ルートに ChatEditor を（再）描画する共通処理。
// 1. composerTags / pastedImages / pastedFiles はモック状態に書き込み、残りの props は ChatEditor へそのまま渡す。
// 2. 'composerIntegrations' in props で「キー自体が指定されたか」を判定する。undefined を明示した場合も
//    「部品なし」として尊重し、未指定のときだけ TEST_COMPOSER_INTEGRATIONS を使う。
// 3. ポータル（portal: 別 DOM ノードへ描画する仕組み）の描画先、カスタマイズ設定、i18n（多言語化）の Provider で包む。
function renderChatEditorInto(
  root: Root,
  portalRoot: HTMLDivElement,
  props: ChatEditorRenderProps,
) {
  const {
    composerTags,
    pastedImages,
    pastedFiles,
    customization,
    language = 'en',
    renderComposerTagTooltip,
    onComposerTagClick,
    ...chatEditorProps
  } = props;
  const resolvedIntegrations =
    'composerIntegrations' in props
      ? props.composerIntegrations
      : TEST_COMPOSER_INTEGRATIONS;
  if (composerTags) {
    mockComposerCoreState.composerTags = composerTags;
  }
  if (pastedImages) {
    mockComposerCoreState.pastedImages = pastedImages;
  }
  if (pastedFiles) {
    mockComposerCoreState.pastedFiles = pastedFiles;
  }

  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <WebShellCustomizationProvider
          value={{
            ...customization,
            renderComposerTagTooltip,
            onComposerTagClick,
          }}
        >
          <I18nProvider language={language}>
            <ChatEditor
              onSubmit={() => undefined}
              commands={[]}
              showChatWidthToggle={false}
              currentMode="default"
              currentModel="qwen"
              {...chatEditorProps}
              composerIntegrations={resolvedIntegrations}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

// 【補足】タッチ端末用のコンポーザー（CodeMirror ではなく素の textarea を使うモバイル用バックエンド）が有効な状態を再現する。
// satisfies は「型に合っているか検査するが、変数の型推論は変えない」TypeScript 4.9+ の演算子。
function touchComposer() {
  composerCoreState.mobileComposer = {
    textareaRef: createRef<HTMLTextAreaElement>(),
    expandedTextareaRef: createRef<HTMLTextAreaElement>(),
    value: '',
    onChange: vi.fn(),
    onBlur: vi.fn(),
    placeholder: 'Ask anything',
  } satisfies MobileComposerBackend;
}

// 【補足】テスト用の描画ヘルパー。本番と同じく data-web-shell-root 属性付きのコンテナと
// data-web-shell-portal-root 属性付きのポータル先を body に追加し、そこに ChatEditor を描画して コンテナを返す。
// 戻り値のコンテナに対して querySelector で要素を探し、クリック等のイベントを送ってテストする。
function renderChatEditor(props: ChatEditorRenderProps) {
  const container = document.createElement('div');
  container.dataset.webShellRoot = '';
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  const root = createRoot(container);
  mounted.push({ root, container, portalRoot });
  renderChatEditorInto(root, portalRoot, props);

  return container;
}

// Re-render an already-mounted editor with new props (e.g. to switch the
// upload target while a picker session is conceptually open).
//
// 日本語
// マウント済みのエディタを新しい props で再描画する（例: ピッカー操作中という想定のまま、アップロード先を切り替える）。
// 【補足】アンマウントせずに props だけ変えることで、「状態を保ったまま props が変化したとき」の挙動を検証できる。
function rerenderChatEditor(
  container: HTMLDivElement,
  props: ChatEditorRenderProps,
) {
  const entry = mounted.find((m) => m.container === container);
  if (!entry) throw new Error('container is not mounted by renderChatEditor');
  renderChatEditorInto(entry.root, entry.portalRoot, props);
}

// 【補足】コンポーザーの「グロー（入力中に光る装飾）」の検証。無効化（disabled）時に装飾が消え、キー入力に反応しなくなること。
describe('ChatEditor composer glow', () => {
  it('removes the glow and stops responding to keystrokes when disabled', () => {
    const contentDOM = document.createElement('div');
    composerCoreState.viewRef.current = { contentDOM };
    const container = renderChatEditor({});
    const surface = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-surface]',
    )!;

    expect(surface.querySelector(`.${styles.dacAura}`)).not.toBeNull();
    expect(surface.querySelector(`.${styles.dacHalo}`)).not.toBeNull();
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(true);
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('1.0000');

    rerenderChatEditor(container, {
      customization: { composerGlowEnabled: false },
    });

    expect(surface.querySelector(`.${styles.dacAura}`)).toBeNull();
    expect(surface.querySelector(`.${styles.dacHalo}`)).toBeNull();
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('0.0000');
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(false);
    expect(surface.style.getPropertyValue('--dac-glow-pulse')).toBe('0.0000');

    rerenderChatEditor(container, {
      customization: { composerGlowEnabled: true },
    });
    expect(surface.querySelector(`.${styles.dacHalo}`)).not.toBeNull();
    contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'c' }));
    expect(surface.hasAttribute('data-dac-typing')).toBe(true);
  });
});

// 【補足】composerVariant: 'simple'（簡易版コンポーザー）の検証。簡易版は機能を絞った入力欄で、
// ＋メニュー（追加メニュー）に添付などの基本操作だけを出し、高度な操作やホスト独自の操作は出さない。
// openSimpleMenu() は＋ボタンに pointerdown を送ってメニューを開き、メニューが描画されるポータル先を返す。
describe('ChatEditor simple composer', () => {
  const simple = { composerVariant: 'simple' } as const;

  async function openSimpleMenu(container: HTMLDivElement) {
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="composer-add-menu-trigger"]',
        )!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    return portalRoot;
  }

  // 簡易モードでは＋（追加）入口を提供するが、既定（通常版）の挙動は変えないこと。
  it('provides the add entry in simple mode without changing the default', () => {
    const defaults = renderChatEditor({});
    const explicitDefault = renderChatEditor({
      customization: { composerVariant: 'default' },
    });
    const compact = renderChatEditor({
      customization: simple,
      visibleToolbarActions: ['voice'],
    });

    for (const container of [defaults, explicitDefault]) {
      expect(
        container.querySelector('[data-web-shell-composer-variant="simple"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="composer-add-menu-trigger"]'),
      ).toBeNull();
    }
    expect(
      compact.querySelector('[data-web-shell-composer-variant="simple"]'),
    ).not.toBeNull();
    expect(
      compact.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).not.toBeNull();
    expect(
      compact.querySelector('[data-web-shell-composer-editor]'),
    ).not.toBeNull();
  });

  // モバイル用コンポーザーを展開・折りたたみした後、エディタへのフォーカスを要求すること。
  it('requests editor focus after expanding and collapsing the mobile composer', () => {
    touchComposer();
    const container = renderChatEditor({ customization: simple });
    const composer = container.querySelector('[data-web-shell-composer]')!;
    expect(composer.getAttribute('data-web-shell-composer-variant')).toBe(
      'simple',
    );

    for (const [action, variant] of [
      ['expand', 'default'],
      ['collapse', 'simple'],
    ]) {
      const toggle = composer.querySelector<HTMLButtonElement>(
        `[data-web-shell-composer-${action}]`,
      )!;
      composerCoreState.focus.mockClear();
      act(() => toggle.click());
      expect(composer.getAttribute('data-web-shell-composer-variant')).toBe(
        variant,
      );
      expect(
        composerCoreState.focus,
        `focus after ${action}`,
      ).toHaveBeenCalled();
    }
  });

  // バリアント（simple / 通常）を切り替えてもエディタがマウントし直されない（入力内容を失わない）こと。
  it('preserves the editor mount when switching between variants', () => {
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]');
    expect(editor).not.toBeNull();

    rerenderChatEditor(container, { customization: simple });
    expect(container.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );

    rerenderChatEditor(container, {
      customization: { composerVariant: 'default' },
    });
    expect(container.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );
  });

  // 簡易版で音声入力している間も、エディタと操作ボタンがマウントされ続けること。
  it('keeps the editor and controls mounted throughout simple voice capture', () => {
    const container = renderChatEditor({
      customization: simple,
      visibleToolbarActions: ['voice'],
    });
    const composer = container.querySelector('[data-web-shell-composer]')!;
    const editor = composer.querySelector('[data-web-shell-composer-editor]');
    const add = composer.querySelector(
      '[data-testid="composer-add-menu-trigger"]',
    );
    const submit = composer.querySelector('[data-web-shell-composer-submit]');
    expect(editor).not.toBeNull();
    expect(add).not.toBeNull();
    expect(submit).not.toBeNull();

    act(() => voiceButtonState.onActiveChange?.(true));
    expect(composer.hasAttribute('data-web-shell-simple-voice-active')).toBe(
      true,
    );
    expect(composer.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );
    expect(
      composer.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBe(add);
    expect(composer.querySelector('[data-web-shell-composer-submit]')).toBe(
      submit,
    );

    act(() => voiceButtonState.onActiveChange?.(false));
    expect(composer.hasAttribute('data-web-shell-simple-voice-active')).toBe(
      false,
    );
    expect(composer.querySelector('[data-web-shell-composer-editor]')).toBe(
      editor,
    );
    expect(
      composer.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBe(add);
    expect(composer.querySelector('[data-web-shell-composer-submit]')).toBe(
      submit,
    );
  });

  // 【補足】it.each: 同じテスト本体を配列の各値（ここでは 'session' と 'images'）で繰り返し実行する。%s にその値が入る。
  // 準備中（preparing）の間は待機中のマイクボタンを隠すが、録音中のものは隠さないこと。
  it.each(['session', 'images'] as const)(
    'keeps the idle microphone hidden while preparing %s without hiding active capture',
    (source) => {
      composerCoreState.hasContent = false;
      composerCoreState.pendingImageBatchCount = source === 'images' ? 1 : 0;
      const props = {
        customization: simple,
        visibleToolbarActions: ['voice'] as const,
        isPreparing: source === 'session',
      };
      const container = renderChatEditor(props);
      const voice = container.querySelector<HTMLElement>(
        '[data-web-shell-simple-voice]',
      )!;
      expect(voice.hidden).toBe(true);
      expect(
        container.querySelector('[data-web-shell-simple-idle]'),
      ).toBeNull();
      const submit = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
      expect(submit.disabled).toBe(true);
      expect(submit.getAttribute('aria-label')).toBe('Loading...');

      act(() => voiceButtonState.onActiveChange?.(true));
      expect(voice.hidden).toBe(false);
      act(() => voiceButtonState.onActiveChange?.(false));
      expect(voice.hidden).toBe(true);

      composerCoreState.pendingImageBatchCount = 0;
      rerenderChatEditor(container, { ...props, isPreparing: false });
      expect(voice.hidden).toBe(false);
      expect(
        container.querySelector('[data-web-shell-simple-idle]'),
      ).not.toBeNull();
    },
  );

  // 高度な操作やホスト提供の操作を簡易版のメニューに出さないこと。
  it('keeps advanced and host controls out of the simple menu', async () => {
    const props: ChatEditorRenderProps = {
      customization: {
        ...simple,
        renderComposerToolbarStart: () => <button>Host start action</button>,
        renderComposerToolbarEnd: () => <button>Host end action</button>,
        renderComposerToolbarRight: () => <button>Host right action</button>,
      },
      visibleToolbarActions: ['approvalMode', 'model', 'contextUsage'],
      availableModels: [{ id: 'qwen', label: 'Qwen' }],
      contextUsageAlwaysVisible: true,
      onShowContextUsage: vi.fn(),
    };
    const container = renderChatEditor(props);

    expect(container.querySelector('[data-web-shell-mode-button]')).toBeNull();
    expect(container.querySelector('[data-web-shell-model-button]')).toBeNull();
    expect(container.textContent).not.toContain('Host start action');
    const menu = await openSimpleMenu(container);
    expect(menu.querySelector('[data-web-shell-mode-button]')).toBeNull();
    expect(menu.querySelector('[data-web-shell-model-button]')).toBeNull();
    expect(menu.querySelector('[data-web-shell-context-usage]')).toBeNull();
    expect(menu.textContent).not.toContain('Host start action');
    expect(menu.textContent).not.toContain('Host end action');
    expect(menu.textContent).not.toContain('Host right action');

    rerenderChatEditor(container, {
      ...props,
      customization: { ...props.customization, composerVariant: 'default' },
    });
    expect(
      container.querySelector('[data-web-shell-mode-button]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-model-button]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-context-usage]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Host start action');
    expect(container.textContent).toContain('Host end action');
    expect(container.textContent).toContain('Host right action');
  });

  // 除外された任意アクションが、簡易版の入力欄にもメニューにも出ないこと。
  it('keeps excluded optional actions out of the simple input and menu', async () => {
    const container = renderChatEditor({
      customization: simple,
      visibleToolbarActions: [],
      availableModels: [{ id: 'qwen' }],
    });
    const menu = await openSimpleMenu(container);
    for (const root of [container, menu]) {
      expect(root.querySelector('[data-web-shell-mode-button]')).toBeNull();
      expect(root.querySelector('[data-web-shell-model-button]')).toBeNull();
      expect(root.querySelector('[data-testid="voice-button"]')).toBeNull();
    }
  });

  // 送信・無効化・実行中のキャンセル（停止）の挙動が簡易版でも保たれること。
  it('preserves send, disabled, and running cancellation behavior', () => {
    composerCoreState.hasContent = true;
    const onCancel = vi.fn();
    const props = { customization: simple, onCancel };
    const container = renderChatEditor(props);
    const submit = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
    expect(submit().disabled).toBe(false);
    act(() => submit().click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();

    rerenderChatEditor(container, { ...props, disabled: true });
    expect(submit().disabled).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-add-menu-trigger"]',
      )!.disabled,
    ).toBe(true);

    composerCoreState.hasContent = false;
    rerenderChatEditor(container, { ...props, isRunning: true });
    expect(submit().disabled).toBe(false);
    act(() => submit().click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
  });

  // 簡易版の＋メニューからセッション添付（ファイル取り込み）ができること。
  it('ingests session attachments from the simple add menu', async () => {
    const container = renderChatEditor({
      customization: simple,
      workspaceFeaturesEnabled: false,
      attachmentsEnabled: true,
    });
    const menu = await openSimpleMenu(container);
    await act(async () => {
      menu
        .querySelector<HTMLElement>('[data-testid="composer-add-menu-file"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const file = new File(['simple attachment'], 'note.txt', {
      type: 'text/plain',
    });
    const input =
      container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      menu
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([file]);
  });
});

// 【補足】音声入力（dictation: 音声を文字起こしして入力する機能）と Live（リアルタイム音声対話）のツールバー統合の検証。
// 録音中に送信した場合、送信前に録音内容を確定（flush）して入力に挿入する「送信ファイナライザ（finalizer）」の挙動が中心。
describe('ChatEditor voice toolbar integration', () => {
  // ホストのツールバーが voice を許可したとき、音声入力と Live のボタンが並んで表示されること。
  it('keeps dictation and Live together when the host toolbar allows voice', () => {
    const defaults = renderChatEditor({});
    const voiceOnly = renderChatEditor({ visibleToolbarActions: ['voice'] });
    const hidden = renderChatEditor({ visibleToolbarActions: [] });

    for (const container of [defaults, voiceOnly]) {
      expect(
        container.querySelector('[data-testid="voice-button"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="live-voice-button"]'),
      ).not.toBeNull();
    }
    expect(hidden.querySelector('[data-testid="voice-button"]')).toBeNull();
    expect(
      hidden.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
  });

  // 録音中に送信したら、送信処理の前に録音内容を確定してコンポーザーへ挿入すること。
  it('finalizes active dictation into the composer before a submit proceeds', async () => {
    composerCoreState.hasContent = true;
    voiceButtonState.flush.mockResolvedValue('  dictated tail  ');
    renderChatEditor({ visibleToolbarActions: ['voice'] });
    act(() => voiceButtonState.onActiveChange?.(true));

    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(voiceButtonState.flush).toHaveBeenCalledOnce();
    expect(composerCoreState.insertText).toHaveBeenCalledWith('dictated tail ');
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // 確定した録音内容が空なら何も挿入しないこと。
  it('does not insert anything when the finalized dictation is empty', async () => {
    composerCoreState.hasContent = true;
    voiceButtonState.flush.mockResolvedValue('   ');
    renderChatEditor({ visibleToolbarActions: ['voice'] });
    act(() => voiceButtonState.onActiveChange?.(true));

    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(voiceButtonState.flush).toHaveBeenCalledOnce();
    expect(composerCoreState.insertText).not.toHaveBeenCalled();
  });

  // 送信が録音確定を待っている間、送信ボタンを「準備中」表示にすること。
  it('shows the send button as preparing while a submit finalizes dictation', () => {
    composerCoreState.hasContent = true;
    composerCoreState.submitPreparing = true;
    const container = renderChatEditor({ visibleToolbarActions: ['voice'] });
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);
    expect(submit.getAttribute('aria-label')).toBe('Loading...');
    act(() => submit.click());
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  // 送信が録音確定を待っている間も、エージェント実行中の停止ボタンは使えること。
  it('keeps the running-agent stop button usable while a submit finalizes dictation', () => {
    composerCoreState.hasContent = true;
    composerCoreState.submitPreparing = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    )!;
    expect(stop.disabled).toBe(false);
    act(() => stop.click());
    expect(onCancel).toHaveBeenCalledOnce();
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);
  });

  // デスクトップ版でも、録音確定待ちの間に停止操作が使えること。
  it('keeps the desktop stop affordance usable while a submit finalizes dictation', () => {
    // Empty draft during a run: the submit button doubles as the Stop control.
    // 実行中で下書きが空のときは、送信ボタンが停止（Stop）ボタンを兼ねる。
    composerCoreState.hasContent = false;
    composerCoreState.submitPreparing = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(false);
    expect(submit.getAttribute('aria-label')).toBe('esc to cancel');
    act(() => submit.click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  // 下書きが空でも、録音中なら送信（Send）ボタンを有効にすること。
  it('enables Send for an active dictation even with an empty draft', () => {
    composerCoreState.hasContent = false;
    const container = renderChatEditor({ visibleToolbarActions: ['voice'] });
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);

    act(() => voiceButtonState.onActiveChange?.(true));
    expect(submit.disabled).toBe(false);
    act(() => submit.click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();

    act(() => voiceButtonState.onActiveChange?.(false));
    expect(submit.disabled).toBe(true);
  });

  // 送信ファイナライザは録音中だけ登録されること。
  it('installs the submit finalizer only while a capture is active', () => {
    renderChatEditor({ visibleToolbarActions: ['voice'] });
    expect(latestComposerCoreOptions.current?.prepareSubmit).toBeUndefined();

    act(() => voiceButtonState.onActiveChange?.(true));
    expect(latestComposerCoreOptions.current?.prepareSubmit).toBeTypeOf(
      'function',
    );

    act(() => voiceButtonState.onActiveChange?.(false));
    expect(latestComposerCoreOptions.current?.prepareSubmit).toBeUndefined();
  });

  // 実行中に録音中だった場合、ボタンはキャンセルではなく録音内容の送信として働くこと。
  it('sends the dictation instead of cancelling when a capture is active during a run', () => {
    // Touch layouts have no Enter-to-submit: with an active dictation the
    // button must send (queue) it, not take the Stop role.
    //
    // 日本語
    // タッチ用レイアウトには Enter キーでの送信が無い。録音中は、このボタンが停止役ではなく
    // 録音内容を送信（キューに積む）役にならなければならない。
    composerCoreState.hasContent = false;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    act(() => voiceButtonState.onActiveChange?.(true));
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(false);
    expect(submit.getAttribute('aria-label')).toBe('Send message');
    act(() => submit.click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  // 送信ガード（submit guard）が送信を止めている間は、録音中でも Send を無効のままにすること。
  it('keeps Send disabled while submit guards block even with an active capture', () => {
    composerCoreState.hasContent = false;
    composerCoreState.submitBlocked = true;
    const container = renderChatEditor({ visibleToolbarActions: ['voice'] });
    act(() => voiceButtonState.onActiveChange?.(true));
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submit.disabled).toBe(true);
  });

  // 下書きが空のまま録音中でも、停止ボタンに到達できること。
  it('keeps a stop control reachable during dictation on an empty draft', () => {
    composerCoreState.hasContent = false;
    composerCoreState.submitPreparing = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
      visibleToolbarActions: ['voice'],
      isRunning: true,
      onCancel,
    });
    act(() => voiceButtonState.onActiveChange?.(true));
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    );
    expect(stop).not.toBeNull();
    expect(stop!.disabled).toBe(false);
    act(() => stop!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  // 簡易版では、確定した文字起こしを（確認ステップを挟まず）直接挿入すること。
  it('inserts the finalized transcript directly in the simple variant', async () => {
    voiceButtonState.flush.mockResolvedValue('simple tail');
    // Record whether the finalizer was still installed when the insertion
    // happened: direct insertion runs while voiceActive is true; the
    // deferred review path only inserts after the voiceActive=false render
    // uninstalls it — too late for the submit in the same continuation.
    //
    // 日本語
    // 挿入が起きた時点でファイナライザがまだ登録されていたかを記録する。直接挿入は voiceActive が true の間に走るが、
    // 遅延レビュー経路は voiceActive=false での再描画がファイナライザを解除した後にしか挿入しない。
    // それでは同じ継続処理（continuation）内の送信には間に合わない。
    let prepareSubmitAtInsert: unknown;
    composerCoreState.insertText.mockImplementation(() => {
      prepareSubmitAtInsert = latestComposerCoreOptions.current?.prepareSubmit;
    });
    renderChatEditor({
      customization: { composerVariant: 'simple' },
      visibleToolbarActions: ['voice'],
    });
    act(() => voiceButtonState.onActiveChange?.(true));

    const prepareSubmit = latestComposerCoreOptions.current?.prepareSubmit as
      | (() => Promise<void>)
      | undefined;
    expect(prepareSubmit).toBeTypeOf('function');
    await act(async () => {
      await prepareSubmit!();
    });
    expect(composerCoreState.insertText).toHaveBeenCalledWith('simple tail ');
    expect(prepareSubmitAtInsert).toBeTypeOf('function');
  });
});

// 【補足】＋ボタン（addMenu: 添付・参照・スキル等をまとめた追加メニュー）の検証。
// addMenu はホストが visibleToolbarActions に明示的に含めたときだけ表示される「オプトイン」型のアクション。
// 開いたままのファイル選択ダイアログ（file picker）が、セッション切り替えや無効化の後に古い対象へ
// ファイルを取り込んでしまわないこと（取り違え防止）もここで確認している。
describe('ChatEditor add menu (+)', () => {
  const trigger = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-add-menu-trigger"]',
    );

  // addMenu がオプトインされたとき、ツールバーの先頭に描画されること。
  it('renders at the front of the toolbar when addMenu is opted in', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu', 'approvalMode', 'voice'],
    });
    const button = trigger(container);
    expect(button).not.toBeNull();
    const leading = container.querySelector(
      '[data-web-shell-toolbar-leading]',
    )!;
    expect(leading.contains(button)).toBe(true);
    const modeButton = container.querySelector('[data-web-shell-mode-button]')!;
    expect(
      button!.compareDocumentPosition(modeButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  // ツールバー一覧に addMenu が無ければ描画しないこと。
  it('does not render when addMenu is not in the toolbar list', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'voice'],
    });
    expect(trigger(container)).toBeNull();
  });

  // ホスト側が＋入口を自前で持つ場合は、ChatEditor は描画を譲ること。
  it('yields the add entry to the host when the host owns it', () => {
    const container = renderChatEditor({
      customization: { hostOwnsAddMenu: true },
      visibleToolbarActions: ['addMenu', 'approvalMode'],
    });
    expect(trigger(container)).toBeNull();
  });

  // タッチ端末用の「コマンドのみ」入口も同様にホストへ譲ること。
  it('yields the touch commands-only entry to the host too', () => {
    touchComposer();
    const container = renderChatEditor({
      customization: {
        hostOwnsAddMenu: true,
        renderComposerToolbarStart: () => <button>Host add action</button>,
      },
      visibleToolbarActions: ['commands'],
    });
    expect(trigger(container)).toBeNull();
    expect(container.textContent).toContain('Host add action');
  });

  // ホストが持っていない場合は、タッチ用の「コマンドのみ」入口を残すこと。
  it('keeps the touch commands-only entry when the host does not own it', () => {
    touchComposer();
    const container = renderChatEditor({
      visibleToolbarActions: ['commands'],
    });
    expect(trigger(container)).not.toBeNull();
  });

  // ワークスペース操作が無くても、セッション添付は使えること。
  it('keeps session attachments available without workspace actions', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      workspaceFeaturesEnabled: false,
      attachmentsEnabled: true,
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );

    expect(
      portalRoot.querySelector('[data-testid="composer-add-menu-file-attach"]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector(
        '[data-testid="composer-add-menu-file-upload"]:not([data-disabled])',
      ),
    ).toBeNull();
  });

  // ホストがツールバー一覧を渡さないときは既定でオフであること。
  it('stays off by default when the host passes no toolbar list', () => {
    const container = renderChatEditor({});
    expect(trigger(container)).toBeNull();
  });

  // コンポーザーの持ち主（セッション）が変わったら、開いていたファイル選択を破棄すること。
  // 【補足】セッション A で開いた OS のファイル選択ダイアログの結果が、セッション B の入力欄に取り込まれる事故を防ぐ。
  it('discards a pending file picker when the composer owner changes', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      sessionId: 'session-a',
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const staleInput = container.querySelector<HTMLInputElement>(
      'input[type="file"]:not([data-web-shell-upload-input])',
    )!;

    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu'],
      sessionId: 'session-b',
    });
    expect(staleInput.isConnected).toBe(false);

    Object.defineProperty(staleInput, 'files', {
      value: [new File(['hello'], 'note.txt', { type: 'text/plain' })],
      configurable: true,
    });
    await act(async () => {
      staleInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
  });

  // ファイル取り込みが無効になったら、開いていたファイル選択を破棄すること。
  it('discards a pending file picker when file ingestion is disabled', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      customization: { fileUploadEnabled: true },
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const staleInput = container.querySelector<HTMLInputElement>(
      'input[type="file"]:not([data-web-shell-upload-input])',
    )!;

    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu'],
      customization: { fileUploadEnabled: false },
    });
    expect(staleInput.isConnected).toBe(false);
    expect(composerCoreState.focus).toHaveBeenCalled();

    Object.defineProperty(staleInput, 'files', {
      value: [new File(['hello'], 'note.txt', { type: 'text/plain' })],
      configurable: true,
    });
    await act(async () => {
      staleInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
  });

  // コンポーザーが無効化されたら、開いている＋メニューを閉じること。
  it('closes an open add menu when the composer becomes disabled', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
    });
    await openAddSubmenu(container, 'composer-add-menu-file');

    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu'],
      disabled: true,
    });

    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    expect(
      portalRoot.querySelector('[data-testid="composer-add-menu-file"]'),
    ).toBeNull();
  });

  // ワークスペースの機能（capability）が消えたら、開いている＋メニューを閉じること。
  it('closes an open add menu when a workspace capability disappears', async () => {
    composerCoreState.workspaceActionsRef.current = {
      loadExtensionsStatus: vi.fn().mockResolvedValue({
        extensions: [
          {
            name: 'reviewer',
            description: 'Reviews code',
            isActive: true,
          },
        ],
      }),
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
    });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-extensions',
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(
      portalRoot.querySelector(
        '[data-testid="composer-add-menu-extensions-item"]',
      ),
    ).not.toBeNull();

    composerCoreState.workspaceActionsRef.current = undefined;
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { visibleToolbarActions: ['addMenu'] });

    expect(
      portalRoot.querySelector(
        '[data-testid="composer-add-menu-extensions-item"]',
      ),
    ).toBeNull();
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // 【補足】＋メニューを開き、指定 testId のサブメニュー項目をクリックする補助関数。
  // タッチ（mobileComposer あり）では click、デスクトップでは pointerdown でメニューが開く実装に合わせてイベントを切り替えている。
  async function openAddSubmenu(container: HTMLDivElement, testId: string) {
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      trigger(container)!.dispatchEvent(
        new MouseEvent(
          composerCoreState.mobileComposer ? 'click' : 'pointerdown',
          { bubbles: true, button: 0 },
        ),
      );
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(`[data-testid="${testId}"]`)!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    return portalRoot;
  }

  // ＋メニューからの添付が、コンポーザーのファイル取り込み経路（file lane）を通ること。
  it('routes add-menu attachments through the composer file lane', async () => {
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const input =
      container.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([file]);
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // ＋メニューのファイル選択がキャンセルされたら、コンポーザーへフォーカスを戻すこと。
  it('refocuses the composer when the add-menu file picker is canceled', async () => {
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-file',
    );
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-file-attach"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    const input =
      container.querySelector<HTMLInputElement>('input[type=file]')!;
    composerCoreState.focus.mockClear();
    await act(async () => {
      input.dispatchEvent(new Event('cancel'));
    });

    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // ＋メニューからの参照（reference）は、インラインタグの経路を通ること。
  it('routes add-menu references through the inline tag lane', async () => {
    let docLength = 0;
    const dispatch = vi.fn();
    composerCoreState.viewRef.current = {
      state: {
        doc: {
          get length() {
            return docLength;
          },
        },
      },
      dispatch,
    };
    composerCoreState.addTags.mockImplementation(() => {
      docLength = 14;
    });
    composerCoreState.workspaceActionsRef.current = {
      globWorkspace: vi.fn().mockResolvedValue({ matches: ['src/index.ts'] }),
    };
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-reference-file',
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLElement>(
          '[data-testid="composer-add-menu-reference-file-item"]',
        )!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [expect.objectContaining({ kind: 'file', serialized: '@src/index.ts' })],
      { placement: 'inline', position: 'end' },
    );
    expect(dispatch).toHaveBeenCalledWith({
      selection: { anchor: 14 },
      scrollIntoView: true,
    });
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // 【補足】＋メニューのスキル（Skill: 再利用可能なプロンプト/手順）サブメニューから review スキルを選ぶ補助関数。
  async function selectReviewSkill(container: HTMLDivElement) {
    const portalRoot = await openAddSubmenu(
      container,
      'composer-add-menu-skills',
    );
    const skill = portalRoot.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-skills-item"]',
    )!;
    await act(async () => {
      skill.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  }

  // デスクトップでは、既存の下書きを置き換えずにスキルを先頭へ付け加えること。
  it('prepends a skill without replacing the desktop draft', async () => {
    const dispatch = vi.fn();
    const focus = vi.fn();
    composerCoreState.viewRef.current = {
      state: { doc: { toString: () => 'existing draft' } },
      dispatch,
      focus,
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'review', description: '' }],
    });

    await selectReviewSkill(container);

    expect(dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 0, insert: '/review ' },
      selection: { anchor: 8 },
      scrollIntoView: true,
    });
    expect(focus).toHaveBeenCalled();
  });

  // スキルが既に先頭にある場合も、デスクトップのエディタへフォーカスを戻すこと。
  it('refocuses the desktop editor when the skill is already prepended', async () => {
    const dispatch = vi.fn();
    const focus = vi.fn();
    composerCoreState.viewRef.current = {
      state: { doc: { toString: () => '/review existing draft' } },
      dispatch,
      focus,
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'review', description: '' }],
    });

    await selectReviewSkill(container);

    expect(dispatch).not.toHaveBeenCalled();
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // タッチ端末では textarea バックエンド経由でスキルを先頭に付け加えること。
  it('prepends a skill through the textarea backend on touch', async () => {
    composerCoreState.mobileComposer = {
      textareaRef: createRef<HTMLTextAreaElement>(),
      expandedTextareaRef: createRef<HTMLTextAreaElement>(),
      value: 'existing draft',
      onChange: vi.fn(),
      onBlur: vi.fn(),
      placeholder: 'Ask anything',
    } satisfies MobileComposerBackend;
    composerCoreState.getText.mockReturnValue('existing draft');
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'review', description: '' }],
    });

    await selectReviewSkill(container);

    expect(composerCoreState.insertText).toHaveBeenCalledWith('/review ');
    expect(composerCoreState.setText).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea')!.selectionStart,
    ).toBe(0);
  });
});

// 【補足】コンテキスト使用量リング（会話がモデルのコンテキストウィンドウ = 一度に扱える最大トークン数 をどれだけ
// 使っているかを円弧で示すインジケーター）の検証。値が不明なときの扱い、ホバーカードの内容、
// 80% / 95% などのしきい値で色が警告色に変わること、100% 超過時の表示を確認する。
describe('ChatEditor context usage ring', () => {
  const ring = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-web-shell-context-usage]',
    );

  // 観測値 0 を表示し、ホストが用意していない操作ハンドラを勝手に作らず、読み取り専用のポップアップを有効にすること。
  it('shows observed zero and enables a read-only popup without inventing action handlers', async () => {
    const container = renderChatEditor({
      tokenCount: 0,
      contextWindow: 1000,
      contextUsageKnown: true,
      visibleToolbarActions: ['contextUsage'],
    });
    expect(ring(container)!.disabled).toBe(false);
    expect(ring(container)!.textContent).toBe('0.0%');
    await act(async () => ring(container)!.click());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card.querySelector('dl')?.textContent).toContain('0 tokens');
    expect(card.querySelectorAll('button')).toHaveLength(0);
    await act(async () => ring(container)!.click());
    expect(
      document.querySelector('[data-web-shell-context-popover]'),
    ).toBeNull();
  });

  // 明示的な「不明」と Local の推定値を区別し、Local の詳細操作を保つこと。
  it('keeps explicit unknown separate from Local inferred counts and preserves the Local details action', async () => {
    const openDetails = vi.fn();
    const container = renderChatEditor({
      tokenCount: 123,
      contextWindow: 1000,
      contextUsageKnown: false,
      contextUsageAlwaysVisible: true,
      onOpenContextUsage: openDetails,
    });
    expect(ring(container)!.textContent).toBe('');
    await act(async () => ring(container)!.click());
    expect(openDetails).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-web-shell-context-popover]'),
    ).toBeNull();
    rerenderChatEditor(container, {
      tokenCount: 123,
      contextWindow: 1000,
      onOpenContextUsage: openDetails,
    });
    expect(ring(container)!.textContent).toBe('12.3%');
  });

  // ツールバー右側（toolbarRight）で、音声ボタン群の前に描画すること。
  it('renders in toolbarRight before the voice actions', () => {
    const container = renderChatEditor({
      tokenCount: 34_298,
      contextWindow: 100_000,
      onShowContextUsage: vi.fn(),
    });

    const button = ring(container)!;
    expect(button).not.toBeNull();
    expect(button.getAttribute('aria-label')).toBe('34.3% context used');
    expect(button.textContent).toBe('34.3%');
    expect(
      button.querySelector('[data-level]')?.getAttribute('data-level'),
    ).toBe('normal');
    const liveVoice = container.querySelector(
      '[data-testid="live-voice-button"]',
    )!;
    // The ring sits immediately left of the voice cluster.
    // リングは音声ボタン群のすぐ左に置かれる。
    expect(
      button.compareDocumentPosition(liveVoice) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  // contextUsage ツールバーアクションで表示が制御されること。
  it('is controlled by the contextUsage toolbar action', () => {
    const shown = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      visibleToolbarActions: ['contextUsage'],
    });
    const hidden = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      visibleToolbarActions: ['voice'],
    });

    expect(ring(shown)).not.toBeNull();
    expect(ring(hidden)).toBeNull();
  });

  // 使用量やコンテキストウィンドウが不明な間は隠れていること。
  it('stays hidden while usage or the context window is unknown', () => {
    const noUsage = renderChatEditor({ tokenCount: 0, contextWindow: 1000 });
    const noWindow = renderChatEditor({ tokenCount: 100, contextWindow: 0 });

    expect(ring(noUsage)).toBeNull();
    expect(ring(noWindow)).toBeNull();
  });

  // 持ち主のセッションが変わったら、保留中のホバーを破棄すること。
  it('discards a pending hover when the owning session changes', async () => {
    vi.useFakeTimers();
    try {
      const props = {
        sessionId: 'session-a',
        tokenCount: 100,
        contextWindow: 1000,
        onShowContextUsage: vi.fn(),
      };
      const container = renderChatEditor(props);
      act(() =>
        ring(container)!.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true }),
        ),
      );
      rerenderChatEditor(container, { ...props, sessionId: 'session-b' });
      expect(ring(container)).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(350));
      expect(
        document.querySelector('[data-web-shell-context-popover]'),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // 常時表示のリングでは、値が不明でもホバー時の操作を使えること。
  it('keeps live hover actions available for an always-visible ring with unknown counts', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const onOpenContextUsage = vi.fn();
    const onShowContextUsage = vi.fn();
    const getContextUsage = vi.fn();
    const container = renderChatEditor({
      contextUsageAlwaysVisible: true,
      onOpenContextUsage,
      onShowContextUsage,
      contextUsageControls: {
        sessionId: 'session-1',
        captureOwner: () => ({ isCurrent: () => true }),
        canCompress: true,
        compressing: false,
        compress,
        getContextUsage,
      },
    });
    await act(async () => ring(container)!.focus());
    const card = document.querySelector('[data-web-shell-context-popover]')!;
    expect(card.querySelector('dl')).toBeNull();
    expect(ring(container)!.hasAttribute('aria-describedby')).toBe(false);
    expect(container.querySelector('[id$="-description"]')).toBeNull();
    const buttons = Array.from(card.querySelectorAll('button'));
    const compression = buttons.find(
      (button) => button.textContent === 'Compress context',
    )!;
    expect(compression.disabled).toBe(false);
    await act(async () => compression.click());
    expect(compress).toHaveBeenCalledOnce();
    await act(async () =>
      buttons.find((button) => button.textContent === 'View details')!.click(),
    );
    expect(onOpenContextUsage).toHaveBeenCalledOnce();
    expect(onShowContextUsage).not.toHaveBeenCalled();
    expect(getContextUsage).not.toHaveBeenCalled();
  });

  // クリックで詳細パネルを開くこと。
  it('opens the details panel when clicked', () => {
    const onOpenContextUsage = vi.fn();
    const onShowContextUsage = vi.fn();
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      onOpenContextUsage,
      onShowContextUsage,
    });

    act(() => {
      ring(container)!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });

    expect(onOpenContextUsage).toHaveBeenCalledTimes(1);
    expect(onShowContextUsage).not.toHaveBeenCalled();
  });

  // ホストに詳細パネルが無い場合は、会話記録（transcript）のスナップショット表示にフォールバックすること。
  it('falls back to a transcript snapshot when the host has no details panel', () => {
    const onShowContextUsage = vi.fn();
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      onShowContextUsage,
    });

    act(() => {
      ring(container)!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });

    expect(onShowContextUsage).toHaveBeenCalledTimes(1);
  });

  // クリックで詳細パネルを開いたら、会話へのヒントは消すこと。
  it('drops the conversation hint once the click opens the details panel', async () => {
    const container = renderChatEditor({
      tokenCount: 100,
      contextWindow: 1000,
      onOpenContextUsage: vi.fn(),
    });

    await act(async () => {
      ring(container)!.focus();
    });

    const tooltip = document.querySelector('[data-web-shell-context-popover]')!;
    expect(tooltip.textContent).toContain('Context Usage');
    expect(tooltip.textContent).not.toContain(
      'Click to view the breakdown in the conversation.',
    );
  });

  // フォーカス時のホバーカードに「使用量 / 総量」の詳細を表示すること。
  it('shows the used/total detail in the hover card on focus', async () => {
    const container = renderChatEditor({
      tokenCount: 53_600,
      contextWindow: 1_000_000,
      onShowContextUsage: vi.fn(),
    });

    await act(async () => {
      ring(container)!.focus();
    });

    const tooltip = document.querySelector('[data-web-shell-context-popover]')!;
    expect(tooltip.textContent).toContain('Context Usage');
    expect(tooltip.textContent).toContain('5.4%');
    expect(tooltip.textContent).toContain('53,600 tokens');
    expect(tooltip.textContent).toContain('1,000,000 tokens');
    expect(tooltip.textContent).toContain('Remaining946,400 tokens');
    expect(tooltip.textContent).toContain(
      'Click to view the breakdown in the conversation.',
    );
    expect(
      tooltip.querySelector<HTMLElement>('[data-level]')?.style.width,
    ).toBe('5.36%');
    expect(
      document
        .getElementById(ring(container)!.getAttribute('aria-controls')!)
        ?.getAttribute('aria-label'),
    ).toBe('Context Usage');
    expect(
      document.getElementById(
        ring(container)!.getAttribute('aria-describedby')!,
      )?.textContent,
    ).toBe('53,600 of 1,000,000 tokens used');
  });

  // 使用量がコンテキストウィンドウを超えたら、残り容量を 0 と表示すること。
  it('shows zero remaining capacity when usage exceeds the context window', async () => {
    const container = renderChatEditor({
      tokenCount: 120_000,
      contextWindow: 100_000,
      onShowContextUsage: vi.fn(),
    });
    await act(async () => {
      ring(container)!.focus();
    });
    expect(
      document.querySelector('[data-web-shell-context-popover]')?.textContent,
    ).toContain('Remaining0 tokens');
  });

  // 表示ラベルとフォーカス時ツールチップで、%s パーセントの深刻度（severity）を使うこと。
  it.each([
    [60, 'normal'],
    [61, 'warning'],
    [80, 'warning'],
    [81, 'error'],
  ] as const)(
    'uses %s percent severity in the visible label and focused tooltip',
    async (tokenCount, level) => {
      const container = renderChatEditor({
        tokenCount,
        contextWindow: 100,
        onShowContextUsage: vi.fn(),
      });
      await act(async () => {
        ring(container)!.focus();
      });
      expect(
        ring(container)!
          .querySelector('[data-level]')
          ?.getAttribute('data-level'),
      ).toBe(level);
      expect(
        document
          .querySelector('[data-web-shell-context-popover] [data-level]')
          ?.getAttribute('data-level'),
      ).toBe(level);
    },
  );

  // /context パネルと同じしきい値で、円弧の色を段階的に強めること。
  it('escalates the arc color at the /context panel thresholds', () => {
    const arcClass = (container: HTMLElement) =>
      ring(container)!.querySelectorAll('circle')[1].getAttribute('class') ??
      '';

    const warn = renderChatEditor({ tokenCount: 61, contextWindow: 100 });
    const error = renderChatEditor({ tokenCount: 81, contextWindow: 100 });
    const normal = renderChatEditor({ tokenCount: 60, contextWindow: 100 });
    // Both thresholds are strict: exactly 80% is still warning, matching the
    // /context panel.
    //
    // 日本語
    // どちらのしきい値も「より大きい」（strict）判定: ちょうど 80% はまだ warning 扱いで、/context パネルと一致する。
    const atError = renderChatEditor({ tokenCount: 80, contextWindow: 100 });

    expect(arcClass(warn)).toContain('contextRingValueWarning');
    expect(arcClass(error)).toContain('contextRingValueError');
    expect(arcClass(normal)).not.toContain('Warning');
    expect(arcClass(normal)).not.toContain('Error');
    expect(arcClass(atError)).toContain('contextRingValueWarning');
    expect(arcClass(atError)).not.toContain('contextRingValueError');
  });

  // ラベルは実際の超過値を表示しつつ、円弧は 100% で頭打ちにすること。
  it('caps the arc at 100% while the label keeps the real overflow', () => {
    const container = renderChatEditor({
      tokenCount: 150,
      contextWindow: 100,
    });

    const button = ring(container)!;
    expect(button.getAttribute('aria-label')).toBe('150.0% context used');
    expect(button.textContent).toBe('150.0%');
    expect(
      button.querySelector('[data-level]')?.getAttribute('data-level'),
    ).toBe('error');
    const arc = button.querySelectorAll('circle')[1];
    expect(arc.getAttribute('stroke-dashoffset')).toBe('0');
  });
});

// 【補足】添付カードの表示検証。貼り付けた長文（large paste）は「折りたたまれたカード」として表示され、
// タイトル（本文の 1 行目）、サイズ、展開ボタンを持つ。画像・ファイルのプレビュー、添付有無のホストへの通知も確認する。
describe('ChatEditor attachment reporting', () => {
  // 添付をファイルアイコン・タイトル・種類付きで描画すること。
  it('renders attachments with a file icon, title, and type', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'report.html',
          media_type: 'text/html',
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(
      attachments?.querySelector('[data-file-type-icon="html"]'),
    ).not.toBeNull();
    expect(
      attachments?.querySelector('[title="report.html"]')?.textContent,
    ).toBe('report.html');
    expect(attachments?.querySelector('[title="HTML"]')?.textContent).toBe(
      'HTML',
    );
    expect(
      attachments?.querySelector('button[aria-label="Remove report.html"]'),
    ).not.toBeNull();
  });

  // 折りたたまれた貼り付けをサイズ付きで表示し、要求に応じて展開すること。
  it('shows a folded paste with its size and expands it on request', () => {
    const text = `${'line\n'.repeat(199)}line`;
    const onAttachmentPreview = vi.fn();
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text,
          size: 1000,
        },
      ],
      onAttachmentPreview,
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).toContain('1000 B');
    expect(attachments?.textContent).not.toContain('lines');

    // The action leads the second line and the size follows it.
    // 操作ボタンが 2 行目の先頭に来て、サイズがその後に続く。
    const meta = container.querySelector<HTMLElement>(
      '[class*="fileChipMeta"]',
    );
    expect(meta?.firstElementChild?.className).toContain('fileChipExpand');
    expect(meta?.lastElementChild?.textContent).toBe('1000 B');

    const buttons = Array.from(attachments?.querySelectorAll('button') ?? []);
    expect(buttons).toHaveLength(3);
    act(() => {
      buttons
        .find((button) => button.className.includes('fileChipTitle'))!
        .click();
    });
    expect(onAttachmentPreview).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pasted-text.txt', text }),
    );

    const expand = buttons.find((button) =>
      button.textContent?.includes('Show inline'),
    )!;
    expect(expand).toBeDefined();
    act(() => {
      expand.click();
    });
    expect(composerCoreState.expandPastedText).toHaveBeenCalledWith(0);
  });

  // 折りたたまれた貼り付けのタイトルには、ファイル名ではなく本文の 1 行目を使うこと。
  it('titles a folded paste with its first line instead of the file name', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'ERROR connection refused\nstack line\n'.repeat(100),
          size: 4000,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    const title = container.querySelector<HTMLElement>(
      '[class*="fileChipTitle"]',
    );
    expect(title?.textContent?.replace(/…$/, '')).toBe(
      'ERROR connection refused stack line'.slice(0, PASTE_TITLE_MAX_CHARS),
    );
    expect(title?.getAttribute('title')).toBe(title?.textContent);
    expect(attachments?.textContent).not.toContain('pasted-text.txt');
  });

  // 1 行目が 1 単語だけなら、次の行まで続けてタイトルを埋めること。
  it('fills the title past a one-word first line', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'import\n  { spawn }\n  from child_process;\n'.repeat(50),
          size: 2000,
        },
      ],
    });
    const title =
      container.querySelector<HTMLElement>('[class*="fileChipTitle"]')
        ?.textContent ?? '';
    // The one-word first line is not the whole title: it runs into the next.
    // 1 単語の 1 行目だけがタイトルではなく、次の行へと続いていく。
    expect(title).toContain('import {');
    expect(title.length).toBeLessThanOrEqual(PASTE_TITLE_MAX_CHARS + 1);
  });

  // タイトルを長さ上限付きの 1 行に切り詰めること（上限は PASTE_TITLE_MAX_CHARS）。
  it('clips the title to a single line of bounded length', () => {
    const firstLine = `head ${'x'.repeat(200)}`;
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: `${firstLine}\n${'tail\n'.repeat(200)}`,
          size: 4000,
        },
      ],
    });
    const title = container.querySelector<HTMLElement>(
      '[class*="fileChipTitle"]',
    );
    expect(title?.textContent?.endsWith('…')).toBe(true);
    expect(title?.textContent).not.toContain('tail');
    expect(title?.textContent?.length ?? 0).toBeLessThanOrEqual(
      PASTE_TITLE_MAX_CHARS + 1,
    );
  });

  // 表示する本文が無いときはファイル名にフォールバックすること。
  it('falls back to the file name when there is no content to show', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: '\n\n   \n'.repeat(100),
          size: 1200,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).toContain('pasted-text.txt');
  });

  // インラインの本文を持たない貼り付けファイルには展開ボタンを付けないこと。
  it('leaves a pasted file without inline text without an expand action', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'photo.png',
          media_type: 'image/png',
          size: 2048,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).not.toContain('Show inline');
    expect(attachments?.textContent).not.toContain('lines');
  });

  // サイズだけを表示し、行数は表示しないこと。
  it('shows only the size, with no line count', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'x'.repeat(8000),
          size: 8000,
        },
      ],
    });
    const attachments = container.querySelector(
      '[data-web-shell-composer-attachments]',
    );
    expect(attachments?.textContent).toContain('7.8 KB');
    expect(attachments?.textContent).not.toContain('lines');
  });

  // サイズ情報を持たないテキストカードではサイズを省略すること。
  it('omits the size for a text card that carries none', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: '中文'.repeat(100),
        },
      ],
    });
    const meta = container.querySelector<HTMLElement>(
      '[class*="fileChipMeta"]',
    );
    expect(meta?.textContent).not.toContain(' B');
    // The action survives on its own when there is no size to show.
    // 表示するサイズが無くても、操作ボタンは単独で残る。
    expect(meta?.lastElementChild?.textContent).toBe('Show inline');
  });

  // クリックされた操作ボタンのカードを展開すること（別のカードではなく）。
  it('expands the card whose action was clicked', () => {
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'pasted-text.txt',
          media_type: 'text/plain',
          text: 'first\n'.repeat(200),
        },
        {
          name: 'pasted-text (1).txt',
          media_type: 'text/plain',
          text: 'second\n'.repeat(200),
        },
      ],
    });
    const expandButtons = Array.from(
      container.querySelectorAll('button'),
    ).filter((button) => button.textContent?.includes('Show inline'));
    expect(expandButtons).toHaveLength(2);

    act(() => {
      expandButtons[1]!.click();
    });

    expect(composerCoreState.expandPastedText).toHaveBeenCalledWith(1);
  });

  // コンポーザーにタグや貼り付け画像があるかどうかを（onAttachmentsChange で）ホストへ報告すること。
  it('reports whether the composer has tags or pasted images', () => {
    const onEmptyAttachmentsChange = vi.fn();
    renderChatEditor({
      onAttachmentsChange: onEmptyAttachmentsChange,
    });
    expect(onEmptyAttachmentsChange).toHaveBeenLastCalledWith(false);

    const onTaggedAttachmentsChange = vi.fn();
    renderChatEditor({
      composerTags: [
        {
          id: 'file:reference',
          kind: 'file',
          value: 'reference',
        },
      ],
      onAttachmentsChange: onTaggedAttachmentsChange,
    });
    expect(onTaggedAttachmentsChange).toHaveBeenLastCalledWith(true);

    const onImageAttachmentsChange = vi.fn();
    renderChatEditor({
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
      onAttachmentsChange: onImageAttachmentsChange,
    });
    expect(onImageAttachmentsChange).toHaveBeenLastCalledWith(true);

    const disabled = renderChatEditor({
      disabled: true,
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
    });
    expect(disabled.querySelector('img')?.nextElementSibling).toHaveProperty(
      'disabled',
      true,
    );
  });

  // 貼り付け画像をクリックしたら画像プレビューを開くこと。
  it('opens the image preview when a pasted image is clicked', () => {
    const onImagePreview = vi.fn();
    const container = renderChatEditor({
      pastedImages: [{ data: 'abc', media_type: 'image/png' }],
      onImagePreview,
    });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    const imageStrip = container.querySelector(
      '[data-web-shell-composer-images]',
    );
    const editor = container.querySelector('[data-web-shell-composer-editor]');
    const content = container.querySelector(
      '[data-web-shell-composer-content]',
    );
    expect(imageStrip?.parentElement).toBe(content);
    expect(editor?.closest('[data-web-shell-composer-content]')).toBe(content);
    act(() => img!.click());
    expect(onImagePreview).toHaveBeenCalledWith('data:image/png;base64,abc');
  });

  // インライン本文の無いチップをクリックしたらプレビューを開くこと。
  it('opens the preview when a chip without inline text is clicked', () => {
    const onAttachmentPreview = vi.fn();
    const container = renderChatEditor({
      pastedFiles: [
        {
          name: 'notes.txt',
          media_type: 'text/plain',
          size: 16,
        },
      ],
      onAttachmentPreview,
    });

    act(() => {
      (
        container.querySelector(
          'button[class*="fileChipPreview"]',
        ) as HTMLElement
      ).click();
    });

    expect(onAttachmentPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'notes.txt',
      }),
    );
    expect(container.textContent).not.toContain('16 B');
    expect(
      container
        .querySelector('[class*="fileChip"]')
        ?.querySelectorAll('button'),
    ).toHaveLength(2);
  });
});

// 【補足】入力欄上部に並ぶタグ（composer tag: 参照ファイル等を表すチップ）のアイコン表示の検証。
describe('ChatEditor composer tag icons', () => {
  // 上部タグに組み込みアイコンを描画すること。
  it('renders built-in icons for top composer tags', () => {
    const kinds = ['extension', 'file', 'mcp', 'skill'] as const;
    const container = renderChatEditor({
      visibleToolbarActions: [],
      composerTags: kinds.map((kind) => ({
        id: `${kind}:reference`,
        kind,
        value: kind,
      })),
    });

    expect(
      container.querySelectorAll('[style*="--composer-tag-icon-url"]'),
    ).toHaveLength(kinds.length - 1);
    expect(
      container.querySelector('[data-file-type-icon="file"]'),
    ).not.toBeNull();
  });

  // 上部タグのカスタムアイコン URL が安全でない（javascript: 等）場合は拒否すること。【補足】XSS 対策の確認。
  it('rejects unsafe custom icon URLs for top composer tags', () => {
    const container = renderChatEditor({
      visibleToolbarActions: [],
      composerTags: [
        {
          id: 'custom:reference',
          value: 'reference',
          icon: 'javascript:alert(1)',
        },
      ],
    });

    expect(container.innerHTML).not.toContain('javascript:alert');
    expect(
      container.querySelector('[style*="--composer-tag-icon-url"]'),
    ).toBeNull();
  });
});

// 【補足】Git ブランチ表示チップ（ツールバー上の現在ブランチ表示とブランチピッカー）の検証。
describe('ChatEditor git branch toolbar integration', () => {
  // ブランチアクションが表示対象なら、Git ブランチ表示を出すこと。
  it('shows the git branch indicator when the branch action is visible', () => {
    const container = renderChatEditor({
      gitBranch: 'feature/web-shell',
      visibleToolbarActions: ['gitBranch'],
    });

    expect(
      container.querySelector(
        '[aria-label="Current Git branch: feature/web-shell"]',
      ),
    ).not.toBeNull();
  });

  // ブランチピッカーへワークスペースの Git 状態を渡し、操作ヒント（未コミット変更の有無など）に使わせること。
  it('hands the workspace git status to the branch picker for its action hints', () => {
    const container = renderChatEditor({
      gitBranch: 'feature/web-shell',
      gitStatus: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'feature/web-shell',
        operation: 'rebase',
        unstaged: 4,
        computedAt: 1,
      },
      visibleToolbarActions: ['gitBranch'],
    });

    const picker = container.querySelector('[data-testid="branch-picker"]');
    expect(picker?.getAttribute('data-status-operation')).toBe('rebase');
    expect(picker?.getAttribute('data-status-unstaged')).toBe('4');
  });

  // ブランチ名も表示アクションも無ければ、Git ブランチ表示を隠すこと。
  it('hides the git branch indicator without a branch or visible action', () => {
    expect(
      renderChatEditor({
        visibleToolbarActions: ['gitBranch'],
      }).querySelector('[aria-label^="Current Git branch:"]'),
    ).toBeNull();
    expect(
      renderChatEditor({
        gitBranch: 'main',
        visibleToolbarActions: [],
      }).querySelector('[aria-label^="Current Git branch:"]'),
    ).toBeNull();
  });
});

// 【補足】ワークスペース（作業ディレクトリ = cwd）の選択・表示チップの検証。
describe('ChatEditor workspace toolbar integration', () => {
  // workspace アクションでワークスペース選択の表示を制御すること。
  it('controls the workspace selector with the workspace action', () => {
    const props = {
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/main',
          label: 'main',
          primary: true,
          trusted: true,
        },
        {
          id: 'api',
          cwd: '/work/api',
          label: 'api',
          primary: false,
          trusted: true,
        },
      ],
      onSelectWorkspace: vi.fn(),
    };

    expect(
      renderChatEditor({
        ...props,
        visibleToolbarActions: ['workspace'],
      }).querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();
    expect(
      renderChatEditor({
        ...props,
        visibleToolbarActions: [],
      }).querySelector('button[aria-label="Workspace"]'),
    ).toBeNull();
  });

  // Live 用には従来の入力履歴フォールバック（legacy history fallback）を残しつつ、スタンドアロンの下書きは分離すること。
  // 【補足】composerScopeKey が 'live' なら disableLegacyHistoryFallback=false、'standalone' や Managed のキーなら true として
  // useComposerCore() に渡されることを latestComposerCoreOptions で確認している。
  it('keeps legacy history fallback for Live but isolates standalone drafts', () => {
    renderChatEditor({
      composerScopeKey: 'live',
      workspaceFeaturesEnabled: false,
    });
    expect(
      latestComposerCoreOptions.current?.disableLegacyHistoryFallback,
    ).toBe(false);

    renderChatEditor({
      composerScopeKey: 'standalone',
      workspaceFeaturesEnabled: false,
    });
    expect(
      latestComposerCoreOptions.current?.disableLegacyHistoryFallback,
    ).toBe(true);
    renderChatEditor({
      composerScopeKey: 'managed:tenant:actor:session',
      workspaceFeaturesEnabled: false,
      disableLegacyHistoryFallback: true,
      shellModeEnabled: false,
    });
    expect(
      latestComposerCoreOptions.current?.disableLegacyHistoryFallback,
    ).toBe(true);
    expect(latestComposerCoreOptions.current?.shellModeEnabled).toBe(false);
  });

  // workspace アクションが表示対象なら、ワークスペース表示を出すこと。
  it('shows the workspace indicator when the workspace action is visible', () => {
    const container = renderChatEditor({
      workspaceName: 'api',
      workspaceTitle: '/work/api',
      visibleToolbarActions: ['workspace'],
    });
    const chip = container.querySelector('[aria-label="Workspace: api"]');
    expect(chip).not.toBeNull();
    // The full cwd is surfaced via the hover tooltip (mirroring the git branch
    // chip), not a native `title` attribute.
    //
    // 日本語
    // cwd のフルパスは（Git ブランチのチップと同様に）ホバー時のツールチップで見せる。ネイティブの `title` 属性は使わない。
    expect(chip?.getAttribute('data-web-shell-workspace-title')).toBe(
      '/work/api',
    );
    expect(chip?.getAttribute('title')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-workspace]'),
    ).not.toBeNull();
  });

  // 明示的な Managed の選択肢が 1 つだけでも、ネイティブのワークスペース選択を残すこと。
  it('retains the native Workspace selector for a sole explicit Managed choice', () => {
    const container = renderChatEditor({
      workspaces: [
        { id: 'ws-a', cwd: 'ws-a', label: 'A', primary: false, trusted: true },
      ],
      onSelectWorkspace: vi.fn(),
      workspaceSelectorAlwaysVisible: true,
      contextChipPlacement: 'below',
      visibleToolbarActions: ['workspace'],
    });
    expect(
      container.querySelector(
        '[data-web-shell-composer-context-row] button[aria-label="Workspace"]',
      ),
    ).not.toBeNull();
  });

  // title が与えられないときは、ツールチップにワークスペース名を使うこと。
  it('falls back to the workspace name for the tooltip when no title is given', () => {
    const container = renderChatEditor({
      workspaceName: 'api',
      visibleToolbarActions: ['workspace'],
    });
    // No `workspaceTitle` → the chip's tooltip uses the name itself.
    // `workspaceTitle` が無い → チップのツールチップは名前そのものを使う。
    expect(
      container
        .querySelector('[data-web-shell-workspace]')
        ?.getAttribute('data-web-shell-workspace-title'),
    ).toBe('api');
  });

  // 名前も表示アクションも無ければ、ワークスペース表示を隠すこと。
  it('hides the workspace indicator without a name or visible action', () => {
    expect(
      renderChatEditor({
        visibleToolbarActions: ['workspace'],
      }).querySelector('[aria-label^="Workspace:"]'),
    ).toBeNull();
    expect(
      renderChatEditor({
        workspaceName: 'api',
        visibleToolbarActions: [],
      }).querySelector('[aria-label^="Workspace:"]'),
    ).toBeNull();
  });

  // ワークスペースのチップを Git ブランチのチップより前に描画すること。
  it('renders the workspace chip before the git branch chip', () => {
    const container = renderChatEditor({
      gitBranch: 'main',
      workspaceName: 'api',
      workspaceTitle: '/work/api',
      visibleToolbarActions: ['workspace', 'gitBranch'],
    });
    const ws = container.querySelector('[data-web-shell-workspace]');
    const git = container.querySelector('[data-web-shell-git-branch]');
    expect(ws).not.toBeNull();
    expect(git).not.toBeNull();
    // The workspace chip must precede the git-branch chip in document order.
    // ドキュメント順で、ワークスペースのチップが Git ブランチのチップより前になければならない。
    expect(
      ws!.compareDocumentPosition(git!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

// 【補足】ワークスペースと Git ブランチの「コンテキストチップ」をどこに置くか（contextChipPlacement）の検証。
// 既定はツールバー内、'below' ならコンポーザーの下の行、'header' ならワークスペースはヘッダー側に任せる。
// workspaceProps / bothChips は両方のチップを表示させるための共通 props。
describe('ChatEditor context chip placement', () => {
  const workspaceProps = {
    workspaces: [
      {
        id: 'primary',
        cwd: '/work/main',
        label: 'main',
        primary: true,
        trusted: true,
      },
      {
        id: 'api',
        cwd: '/work/api',
        label: 'api',
        primary: false,
        trusted: true,
      },
    ],
    onSelectWorkspace: vi.fn(),
  };
  const bothChips = {
    ...workspaceProps,
    gitBranch: 'main',
    visibleToolbarActions: ['workspace', 'gitBranch'] as const,
  };

  // 既定では両方のチップをツールバー内に置くこと。
  it('keeps both chips in the toolbar by default', () => {
    const container = renderChatEditor(bothChips);

    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
  });

  // 両方のチップをコンポーザーの下の行へ移すこと。
  it('moves both chips into the row under the composer', () => {
    const container = renderChatEditor({
      ...bothChips,
      contextChipPlacement: 'below',
    });
    const row = container.querySelector(
      '[data-web-shell-composer-context-row]',
    );

    expect(row).not.toBeNull();
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    expect(surface.contains(row)).toBe(false);
    expect(row!.querySelector('button[aria-label="Workspace"]')).not.toBeNull();
    expect(
      row!.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
    // Neither chip stays behind in the toolbar.
    // どちらのチップもツールバーに残らない。
    const toolbar = container.querySelector('[data-web-shell-toolbar-leading]');
    expect(toolbar!.querySelector('button[aria-label="Workspace"]')).toBeNull();
    expect(
      toolbar!.querySelector('[aria-label^="Current Git branch:"]'),
    ).toBeNull();
  });

  // サービス側（Managed）が持つ Git 操作部品を、Local 用の Git ピッカー無しでワークスペースの横に置くこと。
  it('places a service-owned Git control beside the workspace without a Local Git picker', () => {
    const container = renderChatEditor({
      ...workspaceProps,
      contextChipPlacement: 'below',
      gitContextControl: <button type="button">Managed worktree</button>,
    });
    const row = container.querySelector(
      '[data-web-shell-composer-context-row]',
    )!;
    expect(row.querySelector('button[aria-label="Workspace"]')).not.toBeNull();
    expect(row.textContent).toContain('Managed worktree');
    expect(
      container
        .querySelector('[data-web-shell-composer-surface]')!
        .contains(row),
    ).toBe(false);
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Managed worktree',
      ),
    ).toHaveLength(1);
    expect(container.querySelector('[data-testid="branch-picker"]')).toBeNull();
  });

  // ワークスペースはヘッダーに任せ、Git はツールバーに残すこと。
  it('leaves the workspace to the header and keeps git in the toolbar', () => {
    const container = renderChatEditor({
      ...bothChips,
      contextChipPlacement: 'header',
    });

    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).toBeNull();
    expect(
      container.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
  });

  // git アクションだけが表示対象なら、Git だけのための行を描画すること。
  it('renders the row for git alone when only the git action is visible', () => {
    const container = renderChatEditor({
      gitBranch: 'main',
      visibleToolbarActions: ['gitBranch'],
      contextChipPlacement: 'below',
    });
    const row = container.querySelector(
      '[data-web-shell-composer-context-row]',
    );

    expect(
      row?.querySelector('[aria-label="Current Git branch: main"]'),
    ).not.toBeNull();
    expect(row?.querySelector('button[aria-label="Workspace"]')).toBeNull();
  });

  // スタンドアロン対応があってもコールバックが無いなら、空の行を残さないこと。
  it('does not keep an empty row for standalone support without a callback', () => {
    const props = {
      ...workspaceProps,
      workspaces: workspaceProps.workspaces.slice(0, 1),
      standaloneTargetSupported: true,
      visibleToolbarActions: ['workspace', 'gitBranch'] as const,
      contextChipPlacement: 'below' as const,
    };
    const container = renderChatEditor(props);
    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();

    rerenderChatEditor(container, {
      ...props,
      onSelectStandaloneTarget: vi.fn(),
    });
    expect(
      container.querySelector('button[aria-label="Workspace"]'),
    ).not.toBeNull();

    rerenderChatEditor(container, props);
    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
  });

  // ワークスペースの選択状態を変えずに、制御された（controlled）表示/非表示に従うこと。
  it('follows controlled visibility without changing the workspace selection', () => {
    const onSelectWorkspace = vi.fn();
    const props = {
      ...bothChips,
      onSelectWorkspace,
      selectedWorkspaceCwd: '/work/api',
      workspaceSelectionDisabled: true,
      contextChipPlacement: 'below' as const,
    };
    const container = renderChatEditor(props);
    const workspace = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace"]',
    );
    expect(workspace?.textContent).toContain('api');
    expect(workspace?.disabled).toBe(true);

    for (const visibleToolbarActions of [
      ['workspace'],
      ['gitBranch'],
      [],
    ] as const) {
      rerenderChatEditor(container, { ...props, visibleToolbarActions });
      const row = container.querySelector(
        '[data-web-shell-composer-context-row]',
      );
      expect(Boolean(row)).toBe(visibleToolbarActions.length > 0);
      expect(
        Boolean(row?.querySelector('button[aria-label="Workspace"]')),
      ).toBe(visibleToolbarActions.some((action) => action === 'workspace'));
      expect(Boolean(row?.querySelector('[data-web-shell-git-branch]'))).toBe(
        visibleToolbarActions.some((action) => action === 'gitBranch'),
      );
    }
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });

  // どちらのチップも出せないときは行ごと省略すること。
  it('omits the row when neither chip is available', () => {
    const container = renderChatEditor({
      ...workspaceProps,
      visibleToolbarActions: [],
      contextChipPlacement: 'below',
    });

    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
  });
});

// 【補足】入力欄に挿入された @ファイル参照タグをクリックしたときのプレビュー動作の検証。
describe('ChatEditor file tag preview', () => {
  // 挿入されたファイルタグを添付プレビューで開くこと。
  it('opens an inserted file tag in the attachment preview', () => {
    const onAttachmentPreview = vi.fn();
    const onComposerTagClick = vi.fn();
    renderChatEditor({ onAttachmentPreview, onComposerTagClick });
    const onFileTagClick = latestComposerCoreOptions.current?.[
      'onFileTagClick'
    ] as ((info: { tag: WebShellComposerTag }) => void) | undefined;
    const info = {
      tag: {
        id: 'file:docs/notes.md',
        kind: 'file',
        value: 'docs/notes.md',
        serialized: '@docs/notes.md',
      } satisfies WebShellComposerTag,
    };

    act(() => onFileTagClick?.(info));

    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.md',
      workspacePath: 'docs/notes.md',
    });
    expect(onComposerTagClick).toHaveBeenCalledWith(info);
  });

  // 挿入されたディレクトリのタグはプレビューしないこと。
  it('does not preview an inserted directory tag', () => {
    const onAttachmentPreview = vi.fn();
    renderChatEditor({ onAttachmentPreview });
    const onFileTagClick = latestComposerCoreOptions.current?.[
      'onFileTagClick'
    ] as ((info: { tag: WebShellComposerTag }) => void) | undefined;

    act(() =>
      onFileTagClick?.({
        tag: {
          id: 'file:@docs/',
          kind: 'file',
          value: 'docs',
          metadata: { fileKind: 'directory' },
          serialized: '@docs/',
        },
      }),
    );

    expect(onAttachmentPreview).not.toHaveBeenCalled();
  });
});

// 【補足】上部タグのツールチップ（ホストが renderComposerTagTooltip で独自内容を描画できる）とクリック処理の検証。
// ホストの描画関数が例外を投げても素のタグにフォールバックし、入力欄全体が壊れないことも確認する。
describe('ChatEditor top composer tag tooltip', () => {
  // クリックとキーボード操作で素のタグを活性化し、外側タグの矩形（位置）をハンドラへ渡すこと。
  it('activates the plain tag from click and keyboard with the outer tag rect', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders', removable: false },
    ];
    const onComposerTagClick = vi.fn();
    const container = renderChatEditor({
      onComposerTagClick,
      visibleToolbarActions: [],
    });
    const tag = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag]',
    )!;
    const trigger = tag.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag-trigger]',
    )!;
    const outerRect = { width: 200 } as DOMRect;
    const innerRect = { width: 120 } as DOMRect;
    tag.getBoundingClientRect = vi.fn(() => outerRect);
    trigger.getBoundingClientRect = vi.fn(() => innerRect);

    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
    });

    expect(onComposerTagClick).toHaveBeenCalledTimes(3);
    for (const [info] of onComposerTagClick.mock.calls) {
      expect(info).toMatchObject({
        tag: mockComposerCoreState.composerTags[0],
        placement: 'composer',
        readonly: false,
        anchorRect: outerRect,
      });
    }
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
  });

  // タグを活性化せずに削除できること。
  it('removes a tag without activating it', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders' },
    ];
    const onComposerTagClick = vi.fn();
    const container = renderChatEditor({
      onComposerTagClick,
      visibleToolbarActions: [],
    });
    const remove = container.querySelector<HTMLButtonElement>(
      '[aria-label="Remove orders"]',
    )!;

    act(() => {
      remove.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      remove.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }),
      );
      remove.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }),
      );
    });

    expect(mockComposerCoreState.removeTopTag).toHaveBeenCalledTimes(3);
    expect(mockComposerCoreState.removeTopTag).toHaveBeenCalledWith('orders');
    expect(onComposerTagClick).not.toHaveBeenCalled();
  });

  // カスタムツールチップの描画が例外を投げたら、素のタグにフォールバックすること。
  it('falls back to a plain tag when custom tooltip rendering throws', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders' },
    ];
    const error = new Error('bad composer tooltip');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = renderChatEditor({
      renderComposerTagTooltip: () => {
        throw error;
      },
      visibleToolbarActions: [],
    });

    expect(container.textContent).toContain('Table');
    expect(container.textContent).toContain('orders');
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] composer tag tooltip render failed',
      error,
    );
    warn.mockRestore();
  });

  // 上部タグのカスタム内容を、設定されたポータル先に開くこと。
  it('opens custom content from a top tag in the configured portal root', () => {
    mockComposerCoreState.composerTags = [
      { id: 'orders', label: 'Table', value: 'orders' },
    ];
    const container = renderChatEditor({
      renderComposerTagTooltip: () => 'Table details',
      visibleToolbarActions: [],
    });
    const portalRoot = document.body.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    const tag = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag]',
    );
    const trigger = tag?.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag-trigger]',
    );
    const removeButton = tag?.querySelector<HTMLButtonElement>('button');

    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('role')).toBeNull();
    expect(trigger?.tabIndex).toBe(0);
    expect(removeButton).not.toBeNull();
    expect(trigger?.contains(removeButton ?? null)).toBe(false);
    act(() => trigger?.focus());

    const content = portalRoot?.querySelector<HTMLElement>(
      '[data-web-shell-composer-tag-tooltip]',
    );
    const accessibleTooltip =
      portalRoot?.querySelector<HTMLElement>('[role="tooltip"]');
    expect(content).not.toBeNull();
    expect(content?.textContent).toContain('Table details');
    expect(container.contains(content ?? null)).toBe(false);
    expect(portalRoot?.contains(content ?? null)).toBe(true);
    expect(accessibleTooltip).not.toBeNull();
    expect(trigger?.getAttribute('aria-describedby')).toBe(
      accessibleTooltip?.id,
    );
    expect(tag?.hasAttribute('aria-describedby')).toBe(false);
  });
});

// 【補足】＋メニュー内の BTW（"by the way" = 実行中の本題とは別に投げる「横道の質問」。/btw コマンド）項目の検証。
// 項目を選ぶと下書きの先頭に "/btw " を付けるだけで、送信はしない。添付がある・画像取り込み中・準備中は無効、
// btwEnabled=false やシェルモードでは項目自体を出さない。openBtw() は＋メニューを開いて BTW 項目を返す補助関数。
describe('ChatEditor BTW in the add menu', () => {
  async function openBtw(props: ChatEditorRenderProps = {}) {
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      btwEnabled: true,
      ...props,
    });
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      container
        .querySelector('[data-testid="composer-add-menu-trigger"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    expect(portalRoot.querySelector('[role="menu"]')).not.toBeNull();
    return portalRoot.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-btw"]',
    );
  }

  // 下書き %j から横道の質問を準備するが、送信はしないこと。
  it.each(['', 'Explain this decision'])(
    'prepares a side question from %j without sending',
    async (draft) => {
      composerCoreState.getText.mockReturnValue(draft);
      const item = await openBtw({ isRunning: true });
      expect(item?.textContent).toContain('Ask a side question');
      expect(item?.textContent).toContain('/btw');
      await act(async () => item!.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(composerCoreState.setText).toHaveBeenCalledWith(`/btw ${draft}`);
      expect(composerCoreState.focus).toHaveBeenCalled();
      expect(composerCoreState.submitText).not.toHaveBeenCalled();
    },
  );

  // 既に "/btw" で始まる下書き %j では接頭辞を二重に付けないこと。
  it.each(['/btw', '/btw already asked'])(
    'keeps the existing prefix in %j',
    async (draft) => {
      composerCoreState.getText.mockReturnValue(draft);
      const item = await openBtw();
      await act(async () => item!.click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(composerCoreState.setText).not.toHaveBeenCalled();
      expect(composerCoreState.focus).toHaveBeenCalled();
    },
  );

  // 大文字の既存コマンド（/BTW）を、ローカルの BTW ルーター（振り分け処理）が認識できる小文字に正規化すること。
  it('normalizes an existing uppercase command for the local BTW router', async () => {
    composerCoreState.getText.mockReturnValue('  /BTW\nquestion');
    const item = await openBtw();
    await act(async () => item!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(composerCoreState.setText).toHaveBeenCalledWith('/btw\nquestion');
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // 添付（画像・ファイル・タグ）があると横道の質問にできない理由を表示すること: %j
  it.each([
    { pastedImages: [{ data: 'image', media_type: 'image/png' }] },
    {
      pastedFiles: [
        { name: 'note.txt', media_type: 'text/plain', text: 'note' },
      ],
    },
    {
      composerTags: [
        { id: 'file', type: 'file', label: 'note.txt', value: 'note.txt' },
      ],
    },
  ] satisfies ChatEditorRenderProps[])(
    'explains why attachments cannot become a side question: %j',
    async (props) => {
      const item = await openBtw(props);
      expect(item?.hasAttribute('data-disabled')).toBe(true);
      expect(item?.textContent).toContain('Remove attachments first');
      await act(async () => item!.click());
      expect(composerCoreState.setText).not.toHaveBeenCalled();
    },
  );

  // 画像の取り込みが保留中なら項目を無効にすること。
  it('blocks pending image ingestion', async () => {
    composerCoreState.pendingImageBatchCount = 1;
    const item = await openBtw();
    expect(item?.hasAttribute('data-disabled')).toBe(true);
  });

  // 準備中（isPreparing）なら項目を無効にすること。
  it('blocks preparation', async () => {
    const item = await openBtw({ isPreparing: true });
    expect(item?.hasAttribute('data-disabled')).toBe(true);
  });

  // メインチャット側が有効化（btwEnabled）しない限り項目を出さないこと。
  it('requires the main chat to enable the entry', async () => {
    expect(await openBtw({ btwEnabled: false })).toBeNull();
  });

  // シェルモードでは項目を隠すこと。
  it('hides the entry in shell mode', async () => {
    composerCoreState.shellMode = true;
    expect(await openBtw()).toBeNull();
  });
});

// 【補足】Plan モード（実行前にまず計画を立てさせ、承認後に実行するモード）を＋メニューに置く場合の検証。
// Plan が ON の間はツールバーに「チップ」（✕で解除できる小さなボタン）として表示される。
// 後半は、Plan 終了でチップが消える瞬間にフォーカスを失わないよう、隣の操作部品やコンポーザーへ
// フォーカスを引き渡す（handoff）処理の細かな条件を検証している。フォーカスが body に落ちるとキーボード操作の
// 利用者が現在位置を見失うため、アクセシビリティ上重要。
describe('ChatEditor Plan in the add menu', () => {
  const actions = ['addMenu', 'approvalMode', 'plan', 'model'] as const;
  const planButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-web-shell-plan-button]');

  async function openPlanMenuItem(container: HTMLDivElement) {
    const portalRoot = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    await act(async () => {
      container
        .querySelector('[data-testid="composer-add-menu-trigger"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    // A missing entry only means something once the menu is known to be open.
    // 項目が無いことに意味があるのは、メニューが開いていると分かっている場合だけ。
    const menu = portalRoot.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const entry = portalRoot.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-plan"]',
    );
    if (entry) {
      const rows = menu!.querySelectorAll('[role^="menuitem"]');
      expect(rows[rows.length - 1]).toBe(entry);
    }
    return entry;
  }

  // Plan が ON になるまではツールバーに出さず、メニューから有効化できること。
  it('keeps Plan off the toolbar until it is on and enables it from the menu', async () => {
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: actions,
      onTogglePlan,
    });
    expect(planButton(container)).toBeNull();
    expect(container.querySelector('[data-web-shell-plan-control]')).toBeNull();
    expect(
      container.querySelector('[data-toolbar-measure^="plan:"]'),
    ).toBeNull();

    const item = (await openPlanMenuItem(container))!;
    expect(item.getAttribute('role')).toBe('menuitemcheckbox');
    expect(item.getAttribute('aria-checked')).toBe('false');
    expect(item.textContent).toBe('Plan modePlan first, run after you approve');
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      // The menu runs the choice once it has closed.
      // メニューは閉じた後に選択内容を実行する。
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(onTogglePlan).toHaveBeenCalledOnce();
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
  });

  // 有効な Plan を、権限（承認モード）ボタンの直後に「解除可能なチップ」として表示すること。
  it('reports an enabled Plan as a dismissible chip after the permission control', async () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: actions,
      planMode: true,
      currentMode: 'yolo',
      isRunning: true,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const chip = planButton(container)!;
    expect(
      container.querySelectorAll('[data-web-shell-plan-button]'),
    ).toHaveLength(1);
    expect(chip.hasAttribute('data-web-shell-plan-chip')).toBe(true);
    // The close mark is what makes the chip dismissible. It sits inside the
    // icon slot, which it takes over on hover, rather than trailing the label
    // where revealing it would widen the chip.
    //
    // 日本語
    // 閉じる印（✕）があるからチップを解除できる。印はラベルの後ろではなくアイコン枠の中に置かれ、ホバー時に
    // アイコンと入れ替わる。ラベルの後ろに置くと、表示したときにチップの幅が広がってしまうため。
    const iconSlot = chip.querySelector('[class*="planChipIcon"]')!;
    const closeMarks = chip.querySelectorAll('[class*="planChipClose"]');
    expect(closeMarks).toHaveLength(1);
    // The stylesheet reaches both through a child combinator: the Plan icon
    // first, then the mark stacked over it.
    //
    // 日本語
    // スタイルシートは子結合子（child combinator: `>`）で両方を指定している。Plan アイコンが先、その上に印が重なる。
    expect(Array.from(iconSlot.children)).toEqual([
      iconSlot.querySelector('[style*="mode-icon-url"]'),
      closeMarks[0],
    ]);
    expect(closeMarks[0]!.getAttribute('aria-hidden')).toBe('true');
    expect(closeMarks[0]!.querySelector('svg')).not.toBeNull();
    // The slot the mark fills is the fixed icon box, which is why revealing
    // it cannot change the width of the chip; and the forced-colours repaint
    // is written for the icon being a span.
    //
    // 日本語
    // 印が入る枠は固定サイズのアイコン枠なので、表示してもチップの幅は変わらない。また、強制カラーモード
    // （forced-colors: Windows のハイコントラスト等）での再描画は、アイコンが span であることを前提に書かれている。
    expect(iconSlot.className).toContain('toolBtnModeIcon');
    expect(iconSlot.firstElementChild?.tagName).toBe('SPAN');
    // Hosts that select the Plan control by this hook still find it.
    // このフック（data 属性）で Plan 操作部品を選択しているホストも、引き続き見つけられる。
    expect(chip.hasAttribute('data-web-shell-plan-control')).toBe(true);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.getAttribute('aria-label')).toBe('Plan');
    expect(
      document.getElementById(chip.getAttribute('aria-describedby')!)
        ?.textContent,
    ).toBe(
      'Planning; execute with Full Access after approval. Click to exit planning.',
    );
    const controls = Array.from(
      container.querySelectorAll('[data-web-shell-toolbar-leading] button'),
    );
    expect(controls.indexOf(chip)).toBe(
      controls.indexOf(
        container.querySelector('[data-web-shell-mode-button]')!,
      ) + 1,
    );
    expect(
      (await openPlanMenuItem(container))!.getAttribute('aria-checked'),
    ).toBe('true');

    // Propagation is what closes a menu the chip was clicked on top of.
    // チップの下で開いていたメニューを閉じるのは、イベントの伝播（propagation）によるもの。
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    composerCoreState.focus.mockClear();
    act(() => chip.click());
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    expect(onTogglePlan).toHaveBeenCalledOnce();
    // The chip's own handoff, and the composer surface the click reaches. The
    // permission button above stops propagation, so it added none.
    //
    // 日本語
    // チップ自身のフォーカス引き渡しと、クリックが届いたコンポーザー面の分で 2 回。上の権限ボタンは
    // 伝播を止める（stopPropagation）ので、回数には加わらない。
    expect(composerCoreState.focus).toHaveBeenCalledTimes(2);
    // Controlled: the chip stays until the host reports Plan off.
    // 制御（controlled）コンポーネント: ホストが Plan OFF を報告するまでチップは残る。
    expect(planButton(container)).not.toBeNull();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
  });

  // 入力欄が無効でも操作でき、Plan 終了時には入力欄を飛ばして次へフォーカスを渡すこと。
  it('stays operable with the input disabled and hands focus past it when Plan ends', () => {
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: actions,
      disabled: true,
      planMode: true,
      onTogglePlan,
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-add-menu-trigger"]',
      )!.disabled,
    ).toBe(true);
    // With the input disabled the click cannot move focus into it, so the
    // chip still holds focus when Plan turns off and takes it down with it
    // unless it is handed on.
    //
    // 日本語
    // 入力欄が無効なのでクリックしてもフォーカスはそこへ移れない。そのため Plan が OFF になった時点でも
    // チップがフォーカスを持っており、引き渡さなければチップと一緒にフォーカスも消えてしまう。
    const props = {
      visibleToolbarActions: actions,
      disabled: true,
      onTogglePlan,
    };
    act(() => planButton(container)!.focus());
    act(() => planButton(container)!.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
    // Both hosts go busy inside that click and stay so until the mode has
    // changed, and the chip keeps focus throughout.
    //
    // 日本語
    // どちらのホストもそのクリックの中でビジー状態になり、モードが変わるまでビジーのまま。その間ずっとチップがフォーカスを保つ。
    rerenderChatEditor(container, {
      ...props,
      planMode: true,
      modeControlsDisabled: true,
    });
    expect(document.activeElement).toBe(planButton(container));
    // The mode event can land before the request settles, so the permission
    // control may still be disabled when the chip goes; the model control
    // beside it never is.
    //
    // 日本語
    // モード変更イベントはリクエスト完了より先に届くことがあるため、チップが消える時点で権限ボタンはまだ
    // 無効かもしれない。一方、隣のモデル選択ボタンが無効になることは無い。
    rerenderChatEditor(container, {
      ...props,
      planMode: false,
      modeControlsDisabled: true,
    });
    expect(planButton(container)).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-model-button]'),
    );
  });

  // 権限ボタンが再び有効になったら、チップの隣の権限ボタンを優先してフォーカスを渡すこと。
  it('prefers the permission control beside the chip once it is enabled again', () => {
    const props = {
      visibleToolbarActions: actions,
      disabled: true,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-mode-button]'),
    );
  });

  // ホストがチップの隣に操作部品を出していないなら、どこにもフォーカスを渡さないこと。
  it('hands focus nowhere when the host shows no control beside the chip', () => {
    // The chip renders only where the host lists the add menu, so the
    // narrowest host without a handoff target still keeps it.
    //
    // 日本語
    // チップはホストが＋メニューを列挙している場合にだけ描画されるので、引き渡し先の無い最小構成のホストでもチップは残る。
    const props = {
      visibleToolbarActions: ['addMenu', 'plan'] as const,
      disabled: true,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // チップの隣の唯一の操作部品が無効な間は、どこにもフォーカスを渡さないこと。
  it('hands focus nowhere while the only control beside the chip is disabled', () => {
    // The permission control stays disabled for as long as the reported mode
    // change is in flight, which can outlast the chip.
    //
    // 日本語
    // 権限ボタンは、報告されたモード変更が処理中の間ずっと無効のままで、その期間はチップより長く続くことがある。
    const props = {
      visibleToolbarActions: ['addMenu', 'approvalMode', 'plan'] as const,
      disabled: true,
      modeControlsDisabled: true,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // 利用者がその後フォーカスを別の場所へ移したなら、そこに置いたままにすること。
  it('leaves focus where the user has since put it', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    const elsewhere = document.createElement('input');
    container.appendChild(elsewhere);
    act(() => planButton(container)!.focus());
    // A blur React never hears of, which it listens for as `focusout` on the
    // root: the flag goes stale while the focus does not.
    //
    // 日本語
    // React が感知しない blur（React はこれをルートでの `focusout` として監視している）。
    // フラグは古くなるが、フォーカス自体は古くならない。
    planButton(container)!.addEventListener('focusout', (event) =>
      event.stopPropagation(),
    );
    act(() => elsewhere.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(elsewhere);
  });

  // フォーカスの引き渡しは 1 回だけで、後で入力欄が無効になっても再度は行わないこと。
  it('hands focus on once, not again when the input is later disabled', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
    // The input going disabled re-runs the handoff's effect; a flag left set
    // would send focus to the permission control out of nowhere.
    //
    // 日本語
    // 入力欄が無効になると引き渡し処理の effect（useEffect）が再実行される。フラグが立ったままだと、
    // 何のきっかけも無く権限ボタンへフォーカスが飛んでしまう。
    rerenderChatEditor(container, {
      ...props,
      planMode: false,
      disabled: true,
    });
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(
      container.querySelector('[data-web-shell-mode-button]'),
    );
  });

  // チップがまだマウントされている間は、「フォーカスを持っていた」フラグを消費しないこと。
  it('does not spend the had-focus flag while the chip is still mounted', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    // `disabled` is the one dep of the handoff effect that can flip while
    // Plan is still on — an approval overlay arriving, say — and re-running
    // the effect must not spend the flag on a chip that has not unmounted.
    //
    // 日本語
    // `disabled` は引き渡し effect の依存配列のうち、Plan が ON のまま切り替わりうる唯一の値
    // （例えば承認オーバーレイが出たとき）。effect が再実行されても、まだアンマウントされていないチップのために
    // フラグを使い切ってはならない。
    rerenderChatEditor(container, {
      ...props,
      planMode: true,
      disabled: true,
    });
    expect(document.activeElement).toBe(planButton(container));
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    rerenderChatEditor(container, {
      ...props,
      planMode: false,
      disabled: true,
    });
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-mode-button]'),
    );
  });

  // 粗いポインタ（coarse pointer = タッチ端末）では、フォーカスの引き渡しで画面キーボードを出さないこと。
  it('does not raise the keyboard by handing focus on where the pointer is coarse', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      rerenderChatEditor(container, { ...props, planMode: false });
      expect(composerCoreState.focus).not.toHaveBeenCalled();
      // A button raises no keyboard, so the handoff still happens there.
      // ボタンはキーボードを出さないので、そこへの引き渡しはタッチ端末でも行われる。
      expect(document.activeElement).toBe(
        container.querySelector('[data-web-shell-mode-button]'),
      );
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  // クリックが無くても、フォーカス中のチップの下で Plan が終われば入力欄へフォーカスを渡すこと。
  it('hands focus to the input when Plan ends under a focused chip with no click', () => {
    // The host reports the mode; Plan can end without the chip being used.
    // モードはホストが報告するので、チップを使わなくても Plan が終わることがある。
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(planButton(container)).toBeNull();
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
  });

  // チップがフォーカスを持っていないときに Plan が終わっても、フォーカスには触れないこと。
  it('leaves focus alone when Plan ends while the chip does not hold it', () => {
    const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
    const container = renderChatEditor({ ...props, planMode: true });
    act(() => planButton(container)!.focus());
    act(() => planButton(container)!.blur());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // Plan の引き渡し中は、メニュー項目とチップを inert（操作不能）にすること。
  it('makes the menu entry and the chip inert during a plan handoff', async () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: actions,
      planMode: true,
      modeControlsDisabled: true,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const chip = planButton(container)!;
    // Inert rather than natively disabled: both hosts go busy inside the
    // chip's own click, and a focused button that becomes `disabled` loses
    // focus to the body there and then.
    //
    // 日本語
    // ネイティブの disabled ではなく inert にする理由: どちらのホストもチップ自身のクリックの中でビジーになり、
    // フォーカス中のボタンが `disabled` になると、その瞬間にフォーカスが body へ移ってしまうため。
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    expect(chip.disabled).toBe(false);
    act(() => chip.click());
    const item = (await openPlanMenuItem(container))!;
    expect(item.hasAttribute('data-disabled')).toBe(true);
    // The add menu never disables a row without saying why.
    // ＋メニューは、理由を示さずに行を無効化することは無い。
    expect(item.textContent).toContain('Switching mode');
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(onTogglePlan).not.toHaveBeenCalled();

    rerenderChatEditor(container, { ...props, modeControlsDisabled: false });
    expect(chip.hasAttribute('aria-disabled')).toBe(false);
    act(() => chip.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });

  // 【補足】getBoundingClientRect をスパイして、ツールバーの横幅を疑似的に 0 / 300 にする。
  // 幅が足りなければラベル無し（アイコンのみ）、足りればラベル "Plan" 付きになることを確認する。
  // ツールバーの利用可能幅 $width に合わせてチップのラベルを出し分けること。
  it.each([
    { width: 0, label: '' },
    { width: 300, label: 'Plan' },
  ])(
    'fits the chip label to available toolbar width $width',
    ({ width, label }) => {
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function () {
          if (this.matches('[data-toolbar-measure="plan:expanded"]'))
            return { width: 72 } as DOMRect;
          if (this.matches('[data-toolbar-measure="plan:collapsed"]'))
            return { width: 44 } as DOMRect;
          if (this.querySelector(':scope > [data-web-shell-toolbar-leading]'))
            return { width } as DOMRect;
          return { width: 0 } as DOMRect;
        });
      try {
        const container = renderChatEditor({
          visibleToolbarActions: actions,
          planMode: true,
          onTogglePlan: vi.fn(),
        });
        expect(planButton(container)!.textContent).toBe(label);
        // Where nothing can hover, the close mark replaces the icon only on a
        // chip that still names itself.
        //
        // 日本語
        // ホバーできない環境では、閉じる印がアイコンと入れ替わるのは、まだ名前（ラベル）を表示しているチップだけ。
        expect(planButton(container)!.hasAttribute('data-labelled')).toBe(
          label !== '',
        );
        // The budget is only right if the replicas stand in for the real chip,
        // and the mark, being stacked over the icon, takes no room in either.
        //
        // 日本語
        // 幅の見積もりが正しいのは、計測用の複製（replica）が本物のチップの代わりになっている場合だけ。
        // 印はアイコンの上に重なるので、どちらの複製でも幅を取らない。
        expect(
          container.querySelector(
            '[data-toolbar-measure^="plan:"] [class*="planChipClose"]',
          ),
        ).toBeNull();
        expect(
          container.querySelector('[data-toolbar-measure="plan:collapsed"]')
            ?.textContent,
        ).toBe('');
        expect(
          container.querySelector('[data-toolbar-measure="plan:expanded"]')
            ?.textContent,
        ).toBe('Plan');
      } finally {
        bounds.mockRestore();
      }
    },
  );

  // マウント後に Plan が ON になったときもチップの幅を計測すること。
  it('measures the chip when Plan turns on after mount', () => {
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        if (this.matches('[data-toolbar-measure="plan:expanded"]'))
          return { width: 72 } as DOMRect;
        if (this.matches('[data-toolbar-measure="plan:collapsed"]'))
          return { width: 44 } as DOMRect;
        if (this.querySelector(':scope > [data-web-shell-toolbar-leading]'))
          return { width: 300 } as DOMRect;
        return { width: 0 } as DOMRect;
      });
    try {
      const props = { visibleToolbarActions: actions, onTogglePlan: vi.fn() };
      const container = renderChatEditor(props);
      expect(planButton(container)).toBeNull();
      rerenderChatEditor(container, { ...props, planMode: true });
      expect(planButton(container)!.textContent).toBe('Plan');
    } finally {
      bounds.mockRestore();
    }
  });

  // plan アクションとトグル用ハンドラ（onTogglePlan）の両方が無いと Plan を出さないこと: %j
  it.each([
    { visibleToolbarActions: ['addMenu'] as const, onTogglePlan: vi.fn() },
    { visibleToolbarActions: ['addMenu', 'plan'] as const },
  ])(
    'requires both the plan action and a toggle handler: %j',
    async (props) => {
      const container = renderChatEditor({ ...props, planMode: true });
      expect(planButton(container)).toBeNull();
      expect(await openPlanMenuItem(container)).toBeNull();
    },
  );
});

// A host that lists `plan` without `addMenu` has no menu to hold the entry.
// `plan` を列挙して `addMenu` を列挙しないホストには、項目を入れるメニューが無い。
// 【補足】そのためこのスイートでは Plan をツールバー上のスイッチとして表示する「フォールバック」形態を検証する。
// 後半は承認モード（permission）ドロップダウン・モード選択・モデル選択が、無効化やリストの変化で閉じるときの
// フォーカス引き渡しも扱う。
describe('ChatEditor Plan toolbar switch fallback', () => {
  // Plan スイッチに、状態に応じて変わるアクセシブルな説明（aria-describedby）を関連付けること。
  // 【補足】スクリーンリーダー向けの説明文が「計画前」「承認後に Full Access / Auto Edit で実行」などに切り替わるかを確認する。
  it('associates the Plan switch with its changing accessible description', () => {
    const props = {
      visibleToolbarActions: ['plan'] as const,
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor(props);
    for (const state of [
      {
        planMode: false,
        currentMode: 'yolo',
        description: 'Plan before executing',
      },
      {
        planMode: true,
        currentMode: 'yolo',
        description:
          'Planning; execute with Full Access after approval. Click to exit planning.',
      },
      {
        planMode: true,
        currentMode: 'auto-edit',
        description:
          'Planning; execute with Auto Edit after approval. Click to exit planning.',
      },
      {
        planMode: false,
        currentMode: 'auto-edit',
        description: 'Plan before executing',
      },
    ]) {
      rerenderChatEditor(container, { ...props, ...state });
      const button = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-plan-button]',
      )!;
      act(() => button.focus());
      expect(button.getAttribute('aria-label')).toBe('Plan');
      const descriptionIds = button.getAttribute('aria-describedby');
      expect(descriptionIds).toBeTruthy();
      const description = descriptionIds!
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      expect(description).toBe(state.description);
    }
  });

  // モード操作部品が無効化されたら、開いている権限（承認モード）ドロップダウンを閉じること。
  it('closes an open permission dropdown when mode controls become disabled', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'plan'] as const,
      onSelectMode: vi.fn(),
      onTogglePlan: vi.fn(),
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    rerenderChatEditor(container, { ...props, modeControlsDisabled: true });
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
  });

  // モデルが固定（pinned）されたら選択ボタンを無効化し、開いているモデルメニューを閉じるが、Local の既定値は変えないこと。
  it('disables a pinned model and closes an existing model menu without changing Local defaults', () => {
    const select = vi.fn();
    const props = {
      visibleToolbarActions: ['model'] as const,
      currentModel: 'pinned-model',
      availableModels: [{ id: 'pinned-model' }, { id: 'other-model' }],
      onSelectModel: select,
    };
    const container = renderChatEditor(props);
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
    expect(trigger().disabled).toBe(false);
    act(() => trigger().click());
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    rerenderChatEditor(container, { ...props, modelControlsDisabled: true });
    expect(trigger().disabled).toBe(true);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    act(() => trigger().click());
    expect(select).not.toHaveBeenCalled();
    rerenderChatEditor(container, props);
    act(() => trigger().click());
    const option = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ].find((button) => button.textContent?.includes('other-model'))!;
    act(() => option.click());
    expect(select).toHaveBeenCalledWith('other-model');
  });

  // ホスト向けには権限ポリシーを絞り込み、省略時は Local の全ポリシーを保持すること。
  it('filters policies for a host while retaining all Local policies when omitted', () => {
    const onSelectMode = vi.fn();
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      currentMode: 'default',
      onSelectMode,
    };
    const container = renderChatEditor({
      ...props,
      availableModes: ['default', 'auto-edit'],
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const choices = () => [
      ...document.querySelectorAll<HTMLElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ];
    expect(choices().map((item) => item.textContent)).toHaveLength(2);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]')?.textContent,
    ).not.toContain('Classifier');
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]')?.textContent,
    ).not.toContain('Full Access');
    const edit = choices().find((item) =>
      item.textContent?.includes('Auto Edit'),
    )!;
    act(() => edit.click());
    expect(onSelectMode).toHaveBeenCalledWith('auto-edit');
    rerenderChatEditor(container, props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    expect(choices()).toHaveLength(4);
  });

  // 権限の一覧から Plan を除き、すべての実行ポリシー（承認モード）を保持すること。
  it('omits Plan from permissions and retains every execution policy', () => {
    const onSelectMode = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'plan'],
      planMode: true,
      currentMode: 'yolo',
      onTogglePlan: vi.fn(),
      onSelectMode,
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    expect(
      document.querySelector('[data-web-shell-mode-popover]'),
    ).not.toBeNull();
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    );
    const fullAccess = buttons.find((button) =>
      button.textContent?.includes('(yolo)'),
    );
    expect(fullAccess?.className).toContain('dropdownItemDanger');
    const labels = buttons.map((button) => button.textContent ?? '');
    expect(labels.some((label) => label.includes('(plan)'))).toBe(false);
    for (const mode of ['default', 'auto-edit', 'auto', 'yolo']) {
      expect(labels.some((label) => label.includes(`(${mode})`))).toBe(true);
    }
    act(() =>
      buttons
        .find((button) => button.textContent?.includes('(auto-edit)'))
        ?.click(),
    );
    expect(onSelectMode).toHaveBeenCalledWith('auto-edit');
    expect(
      container
        .querySelector('[data-web-shell-plan-button]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
  });

  // 選択中の Full Access（全操作を承認なしで実行する危険なモード）のボタンを「危険」として印付けること。
  it('marks the selected Full Access trigger as dangerous', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      currentMode: 'yolo',
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.className,
    ).toContain('modeToolBtnDanger');

    rerenderChatEditor(container, {
      visibleToolbarActions: ['approvalMode'],
      currentMode: 'default',
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.className,
    ).not.toContain('modeToolBtnDanger');
  });

  // 与えられたモード選択肢だけを描画し、実際の現在モードは保持すること。
  it('renders only the supplied mode choices and retains the actual current mode', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      currentMode: 'yolo',
      availableModes: ['auto', 'plan', 'default', 'unsupported', 'auto'],
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    expect(trigger.textContent).toContain('Full Access');
    act(() => trigger.click());
    const labels = Array.from(
      document.querySelectorAll('[data-web-shell-toolbar-popover] button'),
    ).map((button) => button.textContent);
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain('(default)');
    expect(labels[1]).toContain('(auto)');
  });

  // 選択肢が空のときはモード選択を無効にすること。
  it('disables the mode picker for an empty list', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      availableModes: [],
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.disabled,
    ).toBe(true);
  });

  // 選択肢が空になったら、開いているモードのドロップダウンを閉じること。
  it('closes an open mode dropdown when the list becomes empty', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeButton.click());
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
    // The list emptying while the trigger holds focus must hand focus to the
    // composer; a disabled button cannot keep it and the body must not get it.
    //
    // 日本語
    // ボタンがフォーカスを持ったまま選択肢が空になったら、フォーカスをコンポーザーへ渡さなければならない。
    // 無効になったボタンはフォーカスを保てず、body にフォーカスが落ちてもいけない。
    act(() => modeButton.focus());
    // A real browser blurs a focused button to the body the moment it becomes
    // disabled; jsdom never does, so emulate the loss explicitly. The handoff
    // must still find the composer.
    //
    // 日本語
    // 実ブラウザでは、フォーカス中のボタンが無効になった瞬間に body へ blur する。jsdom はそうしないので、
    // フォーカスの喪失を明示的に再現する。それでも引き渡し処理はコンポーザーを見つけなければならない。
    act(() => modeButton.blur());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.disabled,
    ).toBe(true);
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // 最初から選択肢が空の場合はフォーカスに触れないこと。
  it('leaves focus alone when the list is empty from the start', () => {
    renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      availableModes: [],
    });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // 選択肢が絞り込まれてフォーカス中の行がアンマウントされたら、フォーカスをコンポーザーへ渡すこと。
  it('hands focus to the composer when a narrowing list unmounts the focused row', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto', 'yolo'],
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const rows = () =>
      document.querySelectorAll<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      );
    expect(rows()).toHaveLength(3);
    act(() => rows()[2]!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    // The picker stays open with the surviving rows; focus cannot stay on the
    // removed row, so it is handed on rather than dropped to the body.
    //
    // 日本語
    // ピッカーは残った行で開いたまま。消えた行にフォーカスは留まれないので、body に落とさず別の要素へ引き渡す。
    expect(rows()).toHaveLength(2);
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // 絞り込み後も残った行にはフォーカスを保つこと。
  it('keeps focus on a row that survives a narrowing', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto', 'yolo'],
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const rows = () =>
      document.querySelectorAll<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      );
    expect(rows()).toHaveLength(3);
    act(() => rows()[0]!.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe(rows()[0]);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // 失われる行が無い（選択肢が増える）変化では、コンポーザーへフォーカスを移さないこと。
  it('leaves the composer unfocused when the mode list widens with no row lost', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default'],
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeButton.focus());
    // A blur that lands nowhere (reading transcript text, say) keeps the
    // ownership record; a widening loses no row and must not steal focus
    // back to the composer.
    //
    // 日本語
    // どこにも着地しない blur（例えば会話記録の文字を読んでいる）では所有記録（ownership record）は残る。
    // 選択肢が増えても行は失われないので、フォーカスをコンポーザーへ奪い返してはならない。
    act(() => modeButton.blur());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // 絞り込みでフォーカス行が残った後に選択肢が空になったら、コンポーザーへフォーカスを渡すこと。
  it('hands focus to the composer when the list empties after a narrowing kept the focused row', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto', 'yolo'],
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const rows = () =>
      document.querySelectorAll<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      );
    expect(rows()).toHaveLength(3);
    act(() => rows()[0]!.focus());
    composerCoreState.focus.mockClear();
    // The narrowing keeps the focused row: focus stays put, and the
    // ownership record must survive for the handoff a later emptying owes.
    //
    // 日本語
    // 絞り込みではフォーカス中の行が残るのでフォーカスはそのまま。後で空になったときに必要な引き渡しのため、
    // 所有記録は残っていなければならない。
    rerenderChatEditor(container, {
      ...props,
      availableModes: ['default', 'auto'],
    });
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe(rows()[0]);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    // A real browser drops an unmounted row's focus to the body; emulate the
    // loss explicitly, as jsdom never fires that blur.
    //
    // 日本語
    // 実ブラウザはアンマウントされた行のフォーカスを body に落とす。jsdom はその blur を発火しないので明示的に再現する。
    act(() => rows()[0]!.blur());
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // $label のとき、開いているピッカーの行からコンポーザーへフォーカスを渡すこと。
  it.each([
    {
      flip: { modeControlsDisabled: true },
      label: 'the controls lock',
    },
    {
      flip: {
        modeControlsDisabled: true,
        availableModes: [] as string[],
      },
      label: 'the controls lock and the list empties',
    },
  ])(
    'hands focus from an open picker row to the composer when $label',
    ({ flip }) => {
      const props = {
        visibleToolbarActions: ['approvalMode'] as const,
        availableModes: ['default', 'auto'],
      };
      const container = renderChatEditor(props);
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
          .click(),
      );
      const row = document.querySelector<HTMLElement>(
        '[data-web-shell-mode-popover] button[title]',
      )!;
      act(() => row.focus());
      composerCoreState.focus.mockClear();
      // The picker's rows are portaled, so they are never inside the toolbar;
      // the handoff must still find them through the ownership record.
      //
      // 日本語
      // ピッカーの行はポータルで別の場所に描画されるのでツールバーの内側には無い。それでも引き渡し処理は所有記録を通じて行を見つけなければならない。
      rerenderChatEditor(container, { ...props, ...flip });
      expect(composerCoreState.focus).toHaveBeenCalled();
    },
  );

  // モードの選択肢が空になっても、開いているモデルのドロップダウンには手を出さないこと。
  it('leaves an open model dropdown alone when the mode list empties', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }, { id: 'other' }],
      currentModel: 'qwen',
    };
    const container = renderChatEditor(props);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
        .click(),
    );
    const popover = () =>
      document.querySelector('[data-web-shell-toolbar-popover]');
    expect(popover()).not.toBeNull();
    const option = popover()!.querySelector<HTMLElement>('button[title]')!;
    act(() => option.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(popover()).not.toBeNull();
  });

  // $label の場合、選択肢が空でも開いているモデルのドロップダウンには手を出さないこと。
  it.each([
    { flip: { disabled: true }, label: 'the input is disabled' },
    { flip: { modeControlsDisabled: true }, label: 'the mode controls lock' },
  ])(
    'leaves an open model dropdown alone with an empty list when $label',
    ({ flip }) => {
      const props = {
        visibleToolbarActions: ['approvalMode', 'model'] as const,
        availableModes: [] as string[],
        availableModels: [{ id: 'qwen' }, { id: 'other' }],
        currentModel: 'qwen',
      };
      const container = renderChatEditor(props);
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
          .click(),
      );
      const popover = () =>
        document.querySelector('[data-web-shell-toolbar-popover]');
      expect(popover()).not.toBeNull();
      const option = popover()!.querySelector<HTMLElement>('button[title]')!;
      act(() => option.focus());
      composerCoreState.focus.mockClear();
      rerenderChatEditor(container, { ...props, ...flip });
      expect(composerCoreState.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(option);
      expect(popover()).not.toBeNull();
    },
  );

  // 自分の選択肢が空になっても、別のエディタインスタンスからフォーカスを奪わないこと。
  it('does not pull focus from another editor instance when its own list empties', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const first = renderChatEditor(props);
    act(() =>
      first
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const row = document.querySelector<HTMLElement>(
      '[data-web-shell-mode-popover] button[title]',
    )!;
    act(() => row.focus());
    const second = renderChatEditor(props);
    composerCoreState.focus.mockClear();
    rerenderChatEditor(second, { ...props, availableModes: [] });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
    expect(
      document.querySelector('[data-web-shell-mode-popover]'),
    ).not.toBeNull();
  });

  // 古い所有記録を持っていても、別インスタンスからフォーカスを奪わないこと。
  it('does not pull focus from another instance when this one holds a stale ownership record', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const first = renderChatEditor(props);
    const firstButton = first.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    // This instance's control held focus and lost it to nowhere, so its
    // ownership record outlives the focus...
    //
    // 日本語
    // このインスタンスの操作部品がフォーカスを持ち、どこでもない場所へ失った。そのため所有記録はフォーカスより長く残る……
    act(() => firstButton.focus());
    act(() => firstButton.blur());
    // ...while the user moves on to another instance's open picker.
    // ……一方、利用者は別インスタンスの開いているピッカーへ移っている。
    const second = renderChatEditor(props);
    act(() =>
      second
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
        .click(),
    );
    const row = document.querySelector<HTMLElement>(
      '[data-web-shell-mode-popover] button[title]',
    )!;
    act(() => row.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(first, { ...props, availableModes: [] });
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });

  // 選択肢が空になったとき、無効なモデル選択ボタンは飛ばしてフォーカスを渡すこと。
  it('hands focus past a disabled model control when the list empties', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }],
      currentModel: 'qwen',
      modelControlsDisabled: true,
      disabled: true,
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.disabled).toBe(true);
    act(() => modeButton.focus());
    const modelFocus = vi.spyOn(modelButton, 'focus');
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, { ...props, availableModes: [] });
    // The disabled model control cannot take focus, and with the input
    // disabled too the handoff goes nowhere rather than to a dead target.
    //
    // 日本語
    // 無効なモデル選択ボタンはフォーカスを受け取れず、入力欄も無効なので、引き渡しは使えない対象ではなく「どこにも渡さない」になる。
    expect(modelFocus).not.toHaveBeenCalled();
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // 入力欄が無効なまま選択肢が空になったら、有効なモデル選択ボタンへフォーカスを渡すこと。
  it('hands focus to an enabled model control when the list empties with the input disabled', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }],
      currentModel: 'qwen',
      disabled: true,
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.disabled).toBe(false);
    act(() => modeButton.focus());
    const modelFocus = vi.spyOn(modelButton, 'focus');
    rerenderChatEditor(container, { ...props, availableModes: [] });
    expect(modelFocus).toHaveBeenCalled();
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // タッチ端末でフォーカスを受け取れるツールバー部品が無いときは、コンポーザーにフォールバックすること。
  it('falls back to the composer on a coarse pointer when no toolbar control can take focus', () => {
    const props = {
      visibleToolbarActions: ['approvalMode'] as const,
      availableModes: ['default', 'auto'],
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    act(() => modeButton.focus());
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      rerenderChatEditor(container, { ...props, availableModes: [] });
      expect(composerCoreState.focus).toHaveBeenCalled();
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  // タッチ端末では、コンポーザーより有効なツールバー部品へフォーカスを渡すこと。
  it('hands focus to an enabled toolbar control rather than the composer on a coarse pointer', () => {
    const props = {
      visibleToolbarActions: ['approvalMode', 'model'] as const,
      availableModes: ['default', 'auto'],
      availableModels: [{ id: 'qwen' }],
      currentModel: 'qwen',
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;
    expect(modelButton.disabled).toBe(false);
    act(() => modeButton.focus());
    const modelFocus = vi.spyOn(modelButton, 'focus');
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      rerenderChatEditor(container, { ...props, availableModes: [] });
      // A programmatic composer focus outside a gesture claims the active
      // element on touch devices without raising the keyboard; an enabled
      // toolbar control takes the handoff instead.
      //
      // 日本語
      // タッチ端末では、ユーザー操作（gesture）の外で行うプログラムからのコンポーザーへの focus は、キーボードを出さずに
      // アクティブ要素だけを奪う。そのため有効なツールバー部品があればそちらが引き渡し先になる。
      expect(modelFocus).toHaveBeenCalled();
      expect(composerCoreState.focus).not.toHaveBeenCalled();
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  // タッチ端末で選択肢が空になっても、ビジー状態の Plan チップへはフォーカスを渡さないこと。
  it('does not hand focus to a busy plan chip when the list empties on a coarse pointer', () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: ['addMenu', 'approvalMode', 'plan'] as const,
      availableModes: ['default', 'auto'],
      planMode: true,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-chip]',
    )!;
    expect(chip.getAttribute('aria-disabled')).toBeNull();
    act(() => modeButton.focus());
    const chipFocus = vi.spyOn(chip, 'focus');
    composerCoreState.focus.mockClear();
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query === '(hover: none) and (pointer: coarse)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      // The mode change's round trip is still in flight when the list
      // empties: the busy chip is inert and must not take the handoff.
      //
      // 日本語
      // 選択肢が空になった時点でモード変更の往復通信がまだ処理中。ビジーなチップは inert なので引き渡し先にしてはならない。
      rerenderChatEditor(container, {
        ...props,
        availableModes: [],
        modeControlsDisabled: true,
      });
      expect(chip.getAttribute('aria-disabled')).toBe('true');
      expect(chipFocus).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(chip);
      expect(composerCoreState.focus).toHaveBeenCalled();
    } finally {
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
    }
  });

  // 実行承認（承認モード）を選べるまま、Plan だけを個別に無効化できること。
  it('can disable Plan independently while keeping execution approval selectable', () => {
    const onSelectMode = vi.fn();
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'plan'],
      planControlsDisabled: true,
      planMode: true,
      currentMode: 'default',
      onSelectMode,
      onTogglePlan,
    });
    const plan = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-button]',
    );
    expect(plan?.disabled).toBe(true);
    act(() => plan!.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    const choice = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Full Access'));
    expect(choice).toBeDefined();
    act(() => choice!.click());
    expect(onSelectMode).toHaveBeenCalledWith('yolo');
    expect(onTogglePlan).not.toHaveBeenCalled();
  });

  // 承認待ちで入力欄が無効になっても、権限と Plan の操作部品は操作できること。
  it('keeps permission and Plan controls operable while approval disables input', () => {
    const onSelectMode = vi.fn();
    const onTogglePlan = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'plan'],
      disabled: true,
      planMode: true,
      currentMode: 'default',
      onSelectMode,
      onTogglePlan,
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click(),
    );
    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ).find((button) => button.textContent?.includes('(yolo)'));
    expect(option).toBeDefined();
    act(() => option!.click());
    expect(onSelectMode).toHaveBeenCalledWith('yolo');
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-plan-button]')
        ?.click(),
    );
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });

  // Plan の引き渡し中は両方の操作部品を無効化し、その後元に戻すこと。
  it('disables both controls during a plan handoff and restores them afterward', () => {
    const onSelectMode = vi.fn();
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: ['approvalMode', 'plan'] as const,
      planMode: true,
      modeControlsDisabled: true,
      onSelectMode,
      onTogglePlan,
    };
    const container = renderChatEditor(props);
    const mode = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    )!;
    const plan = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-button]',
    )!;
    expect(mode.disabled).toBe(true);
    expect(plan.disabled).toBe(true);
    const planControl = plan.closest('[data-web-shell-plan-control]')!;
    expect(planControl.hasAttribute('data-disabled')).toBe(true);
    act(() => {
      mode.click();
      plan.click();
    });
    expect(onTogglePlan).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
    rerenderChatEditor(container, { ...props, modeControlsDisabled: false });
    expect(mode.disabled).toBe(false);
    expect(plan.disabled).toBe(false);
    expect(planControl.hasAttribute('data-disabled')).toBe(false);
    act(() => plan.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });

  // 制御されたトグルを権限ボタンの直後に置き、実行中でも使えること。
  it('places the controlled toggle immediately after permission and allows use while running', () => {
    const onTogglePlan = vi.fn();
    const props = {
      visibleToolbarActions: ['approvalMode', 'plan', 'model'] as const,
      currentMode: 'yolo',
      onTogglePlan,
      isRunning: true,
    };
    const container = renderChatEditor(props);
    const button = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-plan-button]',
    )!;
    const controls = Array.from(
      container.querySelectorAll('[data-web-shell-toolbar-leading] button'),
    );
    expect(controls.indexOf(button)).toBe(
      controls.indexOf(
        container.querySelector('[data-web-shell-mode-button]')!,
      ) + 1,
    );
    expect(button.getAttribute('role')).toBe('switch');
    expect(button.getAttribute('aria-label')).toBe('Plan');
    expect(button.getAttribute('aria-checked')).toBe('false');
    act(() => button.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-checked')).toBe('false');
    rerenderChatEditor(container, { ...props, planMode: true });
    expect(button.getAttribute('aria-checked')).toBe('true');
    rerenderChatEditor(container, { ...props, planMode: false });
    expect(button.getAttribute('aria-checked')).toBe('false');
    expect(
      container.querySelector('[data-toolbar-measure="mode:expanded"]')
        ?.textContent,
    ).toContain('Full Access');
  });

  // ツールバーの利用可能幅 $width に合わせて Plan のラベルを出し分けること。
  it.each([
    { width: 0, label: '' },
    { width: 300, label: 'Plan' },
  ])(
    'fits the Plan label to available toolbar width $width',
    ({ width, label }) => {
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function () {
          if (this.matches('[data-toolbar-measure="plan:expanded"]'))
            return { width: 72 } as DOMRect;
          if (this.matches('[data-toolbar-measure="plan:collapsed"]'))
            return { width: 54 } as DOMRect;
          if (this.querySelector(':scope > [data-web-shell-toolbar-leading]'))
            return { width } as DOMRect;
          return { width: 0 } as DOMRect;
        });
      try {
        const container = renderChatEditor({
          visibleToolbarActions: ['approvalMode', 'plan'],
          onTogglePlan: vi.fn(),
        });
        const button = container.querySelector('[data-web-shell-plan-button]')!;
        const control = container.querySelector(
          '[data-web-shell-plan-control]',
        )!;
        expect(control.textContent).toBe(label);
        expect(control.querySelector('[aria-hidden="true"]') !== null).toBe(
          label === '',
        );
        expect(
          button.querySelector('[data-slot="switch-thumb"]'),
        ).not.toBeNull();
        expect(button.getAttribute('role')).toBe('switch');
        expect(button.getAttribute('aria-label')).toBe('Plan');
      } finally {
        bounds.mockRestore();
      }
    },
  );

  // Plan のツールバーアクションを明示的に指定しない限り（未指定 / 空 / approvalMode のみ）Plan を出さないこと: %j
  it.each([undefined, [], ['approvalMode']] as const)(
    'requires an explicit Plan toolbar action: %j',
    (visibleToolbarActions) => {
      const container = renderChatEditor({
        visibleToolbarActions,
        onTogglePlan: vi.fn(),
      });
      expect(
        container.querySelector('[data-web-shell-plan-button]'),
      ).toBeNull();
    },
  );
});

// 【補足】ツールバー上のポップオーバー（承認モード選択・モデル選択・推論レベル等の小さなメニュー）の検証。
// 選択後にエディタへフォーカスを戻すこと、ツールバー幅の計測（ResizeObserver）が無限ループしないこと、
// モデル一覧の検索・表示名・利用不可モデル（ホストが注入する disabled な行）の扱い、推論レベル（reasoning effort）の
// 表示などを確認する。
describe('ChatEditor toolbar popovers', () => {
  // 承認モードのポップオーバーを開き、選択後にエディタへフォーカスを戻すこと。
  it('opens the approval mode popover and restores editor focus after selection', async () => {
    const onSelectMode = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      onSelectMode,
    });
    const focusTarget = document.createElement('input');
    container.appendChild(focusTarget);
    composerCoreState.focus.mockImplementation(() => focusTarget.focus());

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')
        ?.click();
    });

    const popover = document.querySelector('[data-web-shell-toolbar-popover]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute('data-side')).toBe('top');

    const yolo = Array.from(popover?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.includes('(yolo)'),
    );
    await act(async () => {
      yolo?.click();
      // Long enough to catch a focus restore that arrives from the popover's
      // post-unmount timeout, which is what this asserts does not happen.
      //
      // 日本語
      // ポップオーバーのアンマウント後のタイムアウトから遅れて届くフォーカス復元を捕まえられる程度に長く待つ。
      // そうした復元が「起きないこと」を確認しているため。
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(onSelectMode).toHaveBeenCalledWith('yolo');
    expect(document.activeElement).toBe(focusTarget);
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).toBeNull();
  });

  // 利用可能幅を計測する際、カスタムツールバーの描画ルートも監視すること。
  it('observes custom toolbar render roots when measuring available width', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observed = new Set<Element>();
    globalThis.ResizeObserver = class ResizeObserverMock {
      constructor(_callback: ResizeObserverCallback) {}

      observe(element: Element) {
        observed.add(element);
      }

      unobserve() {}

      disconnect() {}
    };

    try {
      renderChatEditor({
        visibleToolbarActions: [],
        customization: {
          renderComposerToolbarStart: () => (
            <span data-test-toolbar-start>start</span>
          ),
          renderComposerToolbarEnd: () => (
            <span data-test-toolbar-end>end</span>
          ),
          renderComposerToolbarRight: () => (
            <span data-test-toolbar-right>right</span>
          ),
        },
      });

      const toolbarLeading = document.querySelector(
        '[data-web-shell-toolbar-leading]',
      )!;
      expect(observed.has(toolbarLeading)).toBe(false);
      expect(observed.has(toolbarLeading.parentElement!)).toBe(true);
      for (const measurement of document.querySelectorAll(
        '[data-toolbar-measure]',
      )) {
        expect(observed.has(measurement)).toBe(true);
      }

      expect(
        observed.has(document.querySelector('[data-test-toolbar-start]')!),
      ).toBe(true);
      expect(
        observed.has(document.querySelector('[data-test-toolbar-end]')!),
      ).toBe(true);
      expect(
        observed.has(document.querySelector('[data-test-toolbar-right]')!),
      ).toBe(true);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  // addMenu の表示が変わったらツールバーを再計測すること。
  it('remeasures the toolbar when addMenu visibility changes', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let observers = 0;
    globalThis.ResizeObserver = class ResizeObserverMock {
      constructor(_callback: ResizeObserverCallback) {
        observers += 1;
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    };

    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['approvalMode'],
      });
      const before = observers;
      rerenderChatEditor(container, {
        visibleToolbarActions: ['addMenu', 'approvalMode'],
      });
      expect(observers).toBeGreaterThan(before);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  // ツールバーの計測値が交互に変わっても、同期的な無限ループにならないこと。
  it('does not synchronously loop when toolbar measurements alternate', () => {
    let leadingWidthReads = 0;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        if (this.matches('[data-toolbar-measure="mode:expanded"]')) {
          return { width: 50 } as DOMRect;
        }
        if (this.matches('[data-toolbar-measure="mode:collapsed"]')) {
          return { width: 10 } as DOMRect;
        }
        if (
          !this.hasAttribute('data-web-shell-toolbar-leading') &&
          this.querySelector('[data-web-shell-toolbar-leading]')
        ) {
          return { width: 100 } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    const scrollWidth = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function () {
        if (!this.hasAttribute('data-web-shell-toolbar-leading')) return 0;
        leadingWidthReads += 1;
        const modeButton = this.querySelector('[data-web-shell-mode-button]');
        const expanded = Array.from(
          modeButton?.querySelectorAll('span') ?? [],
        ).some((span) => Boolean(span.textContent?.trim()));
        return expanded ? 101 : 50;
      });

    try {
      expect(() =>
        renderChatEditor({ visibleToolbarActions: ['approvalMode'] }),
      ).not.toThrow();
      expect(leadingWidthReads).toBe(1);
    } finally {
      bounds.mockRestore();
      scrollWidth.mockRestore();
    }
  });

  // 幅切替（width toggle）分の余白は、承認モードのラベルに優先して使わせること。
  it('gives the approval label first use of the width toggle space', () => {
    const mode = '[data-web-shell-mode-button]';
    const toggle = 'button[aria-label="Ultra wide"]';
    let toolbarWidth = 213;
    const resizeCallbacks = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly update: () => void) {}

        observe(element: Element) {
          resizeCallbacks.set(element, this.update);
        }

        disconnect() {}
      },
    );
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function () {
        if (this.matches('[data-toolbar-measure="mode:expanded"]')) {
          return { width: 68 } as DOMRect;
        }
        if (this.matches('[data-toolbar-measure="mode:collapsed"]')) {
          return { width: 20 } as DOMRect;
        }
        if (this.querySelector(':scope > [data-web-shell-toolbar-leading]')) {
          return { width: toolbarWidth } as DOMRect;
        }
        if (this.querySelector(':scope > [data-web-shell-composer-submit]')) {
          return { width: this.querySelector(toggle) ? 92 : 60 } as DOMRect;
        }
        return { width: this.matches(toggle) ? 32 : 0 } as DOMRect;
      });
    const scrollWidth = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function () {
        return this.querySelector(mode)?.textContent ? 138 : 90;
      });

    try {
      const container = renderChatEditor({
        showChatWidthToggle: true,
        visibleToolbarActions: ['approvalMode', 'widthMode'],
        onChatWidthModeChange: vi.fn(),
      });
      const toolbar = container.querySelector(
        '[data-web-shell-toolbar-leading]',
      )!.parentElement!;
      const resize = resizeCallbacks.get(toolbar)!;
      for (const width of [213, 260, 213, 185, 213]) {
        toolbarWidth = width;
        for (let frame = 0; frame < 3; frame++) {
          act(resize);
          expect(Boolean(container.querySelector(mode)?.textContent)).toBe(
            width >= 213,
          );
          expect(Boolean(container.querySelector(toggle))).toBe(width === 260);
        }
      }
    } finally {
      bounds.mockRestore();
      scrollWidth.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  // モデルのポップオーバーを開くたびに、ローカルのモデル一覧（catalog）だけを再取得すること。
  it('refreshes only the local catalog each time the model popover opens', () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const refreshLocal = vi.fn().mockResolvedValue(undefined);
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      modelRefresh: { refresh, refreshLocal, refreshing: false },
    });
    const openButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    )!;

    act(() => openButton.click());
    expect(refreshLocal).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();

    act(() => openButton.click());
    expect(refreshLocal).toHaveBeenCalledTimes(1);

    act(() => openButton.click());
    expect(refreshLocal).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
  });

  // 検索可能なモデルのポップオーバーを開き、絞り込んだモデルを選択できること。
  it('opens a searchable model popover and selects the filtered model', () => {
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      availableModels: [
        { id: 'qwen-plus', label: 'Qwen Plus' },
        { id: 'qwen-max', label: 'Qwen Max' },
      ],
      onSelectModel,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });

    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    );
    expect(search).not.toBeNull();
    expect(document.activeElement).toBe(search);
    expect(search?.getAttribute('data-slot')).toBe('input');
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(search, 'max');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const options = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    );
    expect(options.map((option) => option.textContent)).toEqual(['Qwen Max']);
    act(() => options[0]?.click());

    expect(onSelectModel).toHaveBeenCalledWith('qwen-max');
  });

  // 【補足】各行は [推論設定（reasoning controls）, 思考トグルを押したとき onSelectReasoningEffort に渡るはずの値] の組。
  // 期待値が undefined の行は「その方向へは切り替えられない」ケースで、トグルが無効になり何も呼ばれないことを確認する。
  // 要求された方向（ON/OFF）が利用可能なときだけ思考（thinking）を切り替えること: %j
  it.each([
    [
      {
        enabled: false,
        effort: 'medium',
        defaultEffort: 'medium',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
      'medium',
    ],
    [{ enabled: false, effort: 'default', efforts: [] }, 'default'],
    [
      {
        enabled: false,
        effort: 'default',
        efforts: ['low', 'high'],
        canEnable: false,
      },
      undefined,
    ],
    [
      { enabled: false, effort: 'default', efforts: [], canEnable: false },
      undefined,
    ],
    [
      {
        enabled: true,
        effort: 'high',
        efforts: ['low', 'high'],
        canEnable: false,
      },
      'none',
    ],
    [
      {
        enabled: false,
        effort: 'medium',
        defaultEffort: 'medium',
        enableValue: 'default',
        efforts: ['medium'],
      },
      'default',
    ],
    [
      {
        enabled: true,
        effort: 'medium',
        defaultEffort: 'medium',
        efforts: ['medium'],
      },
      'none',
    ],
  ] as const)(
    'toggles thinking only when the requested direction is available for %j',
    async (reasoning, expected) => {
      const onSelectReasoningEffort = vi.fn();
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: 'gpt-5.4',
        availableModels: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
        reasoning: { ...reasoning, efforts: [...reasoning.efforts] },
        onSelectReasoningEffort,
      });
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
          ?.click(),
      );
      const toggle = document.querySelector<HTMLButtonElement>(
        '[data-web-shell-thinking-toggle]',
      );
      expect(toggle).not.toBeNull();
      await act(async () => toggle?.click());
      expect(toggle?.disabled).toBe(expected === undefined);
      if (expected === undefined) {
        expect(onSelectReasoningEffort).not.toHaveBeenCalled();
      } else {
        expect(onSelectReasoningEffort).toHaveBeenCalledWith(
          expected,
          'toggle',
        );
      }
    },
  );

  // DeepSeek の %s ルートでは、対応している推論レベルだけを OFF / 既定 の操作と一緒に描画すること。
  it.each([
    ['official', ['low', 'high', 'max']],
    ['maas-pro', ['high', 'max']],
  ] as const)(
    'renders only supported DeepSeek %s efforts with off and default controls',
    async (route, efforts) => {
      const onSelectReasoningEffort = vi.fn();
      const props: ChatEditorRenderProps = {
        visibleToolbarActions: ['model'],
        currentModel: route,
        availableModels: [{ id: route, label: 'DeepSeek' }],
        reasoning: {
          enabled: true,
          effort: 'high',
          defaultEffort: 'high',
          efforts: [...efforts],
        },
        onSelectReasoningEffort,
      };
      const container = renderChatEditor(props);
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
          ?.click(),
      );
      const controls = document.querySelector(
        '[data-web-shell-model-reasoning]',
      );
      expect(
        Array.from(
          controls?.querySelectorAll('[data-web-shell-effort]') ?? [],
        ).map((button) => button.getAttribute('data-web-shell-effort')),
      ).toEqual(efforts);
      expect(
        controls?.querySelector('[data-web-shell-effort="high"]')?.className,
      ).toContain('reasoningEffortRowActive');
      expect(
        controls?.querySelector('[data-web-shell-effort="max"]')?.className,
      ).not.toContain('reasoningEffortRowActive');
      await act(async () =>
        controls
          ?.querySelector<HTMLButtonElement>('[data-web-shell-effort="max"]')
          ?.click(),
      );
      expect(onSelectReasoningEffort).toHaveBeenLastCalledWith('max');
      rerenderChatEditor(container, {
        ...props,
        reasoning: { ...props.reasoning!, effort: 'max' },
      });
      expect(
        controls?.querySelector('[data-web-shell-effort="max"]')?.className,
      ).toContain('reasoningEffortRowActive');
      expect(
        controls?.querySelector('[data-web-shell-effort="high"]')?.className,
      ).not.toContain('reasoningEffortRowActive');
      await act(async () =>
        controls
          ?.querySelector<HTMLButtonElement>('[data-web-shell-thinking-toggle]')
          ?.click(),
      );
      expect(onSelectReasoningEffort).toHaveBeenLastCalledWith(
        'none',
        'toggle',
      );
      rerenderChatEditor(container, {
        ...props,
        reasoning: { ...props.reasoning!, enabled: false, effort: 'none' },
      });
      await act(async () =>
        document
          .querySelector<HTMLButtonElement>('[data-web-shell-thinking-toggle]')
          ?.click(),
      );
      expect(onSelectReasoningEffort).toHaveBeenLastCalledWith(
        'high',
        'toggle',
      );
    },
  );

  // 実行時に言語を切り替えた後も、固定の推論レベル名をすべて翻訳表示すること。
  it('localizes every fixed effort tier after a runtime language change', () => {
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: 'reasoning-model',
      availableModels: [{ id: 'reasoning-model', label: 'Reasoning Model' }],
      reasoning: {
        enabled: true,
        effort: 'max',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    };
    const container = renderChatEditor(props);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    let controls = document.querySelector('[data-web-shell-model-reasoning]');
    expect(controls?.textContent).toContain('High');
    expect(controls?.textContent).toContain('Max');
    expect(controls?.textContent).not.toContain('reasoning.effort.');

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    rerenderChatEditor(container, { ...props, language: 'zh-CN' });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    controls = document.querySelector('[data-web-shell-model-reasoning]');
    expect(controls?.textContent).toContain('高');
    expect(controls?.textContent).toContain('最高');
    expect(controls?.textContent).not.toContain('High');
    expect(controls?.textContent).not.toContain('reasoning.effort.');
  });

  // 提供元の既定値が不明なときは "Thinking" として描画し、"Default" レベルは出さないこと。
  it('renders an unknown provider default as Thinking without a Default effort', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'reasoning-model',
      availableModels: [{ id: 'reasoning-model', label: 'Reasoning Model' }],
      reasoning: {
        enabled: true,
        effort: 'default',
        efforts: ['low', 'max'],
      },
    });

    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );
    expect(modelButton?.textContent).toContain('Thinking');
    expect(modelButton?.textContent).not.toContain('Default');
    expect(modelButton?.textContent).not.toContain('reasoning.effort.');

    act(() => modelButton?.click());
    const controls = document.querySelector('[data-web-shell-model-reasoning]');
    expect(controls?.textContent).not.toContain('Default');
    expect(
      Array.from(
        controls?.querySelectorAll('[data-web-shell-effort]') ?? [],
      ).every((button) => button.getAttribute('aria-pressed') === 'false'),
    ).toBe(true);
  });

  // 選択もモデル一覧も空になったら、キャッシュしていたモデル名表示を消すこと。
  it('clears the cached model label when the selection and model catalog are empty', () => {
    const props = {
      visibleToolbarActions: ['model'] as const,
      currentModel: 'subscription-model',
      availableModels: [
        { id: 'subscription-model', label: 'Subscription Model' },
      ],
    };
    const container = renderChatEditor(props);
    const button = () =>
      container.querySelector('[data-web-shell-model-button]');
    expect(button()?.getAttribute('aria-label')).toContain(
      'Subscription Model',
    );
    rerenderChatEditor(container, {
      ...props,
      currentModel: '',
      availableModels: [],
    });
    expect(button()?.getAttribute('aria-label')).not.toContain(
      'Subscription Model',
    );
  });

  // 中身の分からないルート ID ではなく、モデルの表示名を出すこと。
  it('displays the model label instead of an opaque route id', () => {
    const routeId = 'qwen-route:v1:abcdefghijklmnop';
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: routeId,
      availableModels: [{ id: routeId, label: 'Provider One' }],
    });

    const button = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );
    expect(button?.textContent).toContain('Provider One');
    expect(button?.textContent).not.toContain(routeId);
  });

  // ドロップダウン項目にモデルの完全な名前を持たせ、ホバーで読めるようにすること。
  it('exposes the complete model name on dropdown items for hover', () => {
    const modelLabel =
      'Qwen Very Long Model Name For Web Shell Reproduction 2026';
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'long-model',
      availableModels: [{ id: 'long-model', label: modelLabel }],
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });

    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ).find((button) => button.textContent?.includes(modelLabel));
    expect(option).not.toBeUndefined();
    expect(option?.title).toBe(modelLabel);
  });

  // ホストが注入したモデルは無効表示にし、選択されても無視すること。
  it('renders host-injected models as disabled and ignores their selection', () => {
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [
        { id: 'qwen-max', label: 'Qwen Max', tooltip: 'Need Pro' },
      ],
      onSelectModel,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });

    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
    );
    expect(disabled?.getAttribute('aria-disabled')).toBe('true');
    expect(disabled?.textContent).toContain('Qwen Max');
    expect(
      disabled?.querySelector('[data-web-shell-unavailable-model-lock]'),
    ).not.toBeNull();
    act(() => disabled?.click());
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();

    const available = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-toolbar-popover] button',
      ),
    ).find((button) => button.textContent?.includes('Qwen Plus'));
    act(() => available?.click());
    expect(onSelectModel).toHaveBeenCalledWith('qwen-plus');
  });

  // 無効なモデルにフォーカスしたとき、ホストの文字列ツールチップを表示すること。
  it('shows a host string tooltip on focus of a disabled model', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [
        { id: 'qwen-max', label: 'Qwen Max', tooltip: 'Need Pro' },
      ],
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
    );
    act(() => disabled?.focus());
    const hint = document.querySelector(
      '[data-web-shell-unavailable-model-tooltip]',
    );
    expect(
      hint?.querySelector('[data-web-shell-unavailable-model-title]')
        ?.textContent,
    ).toBe('Qwen Max');
    expect(hint?.textContent).toContain('Need Pro');
  });

  // ホストのツールチップ内容をマウントし、その中のボタンがクリックされてもピッカーを開いたままにすること。
  it('mounts host tooltip content and keeps the picker open when a button is clicked', () => {
    const onSelectModel = vi.fn();
    const authorize = vi.fn();
    const mount: WebShellUnavailableModelTooltipMount = (container, info) => {
      const button = container.ownerDocument.createElement('button');
      button.type = 'button';
      button.textContent = `Authorize ${info.model.id}`;
      button.addEventListener('click', () => authorize(info.model.id));
      container.append(button);
      return {
        update() {},
        dispose() {
          container.replaceChildren();
        },
      };
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [{ id: 'qwen-max', label: 'Qwen Max' }],
      mountUnavailableModelTooltip: mount,
      onSelectModel,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
    );
    act(() => disabled?.focus());
    const authorizeButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-unavailable-model-tooltip] button',
      ),
    ).find((button) => button.textContent === 'Authorize qwen-max');
    expect(authorizeButton).toBeDefined();
    act(() => authorizeButton?.click());
    expect(authorize).toHaveBeenCalledWith('qwen-max');
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-toolbar-popover]'),
    ).not.toBeNull();
  });

  // 検索結果でも無効なモデルを表示し続けること。
  it('keeps disabled models visible in search results', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
      unavailableModels: [{ id: 'qwen-max', label: 'Qwen Max' }],
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')
        ?.click();
    });
    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    );
    act(() => {
      if (!search) return;
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(search, 'Max');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      document.querySelector(
        '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
      ),
    ).not.toBeNull();
  });

  // 兄弟関係のツールバーポップオーバー間を、切替先を閉じずに行き来できること。
  it('switches between sibling toolbar popovers without dismissing the target', async () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['approvalMode', 'model'],
      currentModel: 'qwen-plus',
      availableModels: [{ id: 'qwen-plus', label: 'Qwen Plus' }],
    });
    const modeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mode-button]',
    );
    const modelButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-model-button]',
    );

    act(() => modeButton?.click());
    expect(modeButton?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      modelButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(modelButton?.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector(
        '[data-web-shell-toolbar-popover] input[type="search"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      modeButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(modeButton?.getAttribute('aria-expanded')).toBe('true');
    expect(
      document.querySelector(
        '[data-web-shell-toolbar-popover] input[type="search"]',
      ),
    ).toBeNull();
  });

  // 承認モードボタンのアクセシブルな名前（aria-label）を翻訳すること。
  it('localizes the approval-mode button accessible name', () => {
    const english = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      language: 'en',
    });
    const chinese = renderChatEditor({
      visibleToolbarActions: ['approvalMode'],
      language: 'zh-CN',
    });

    expect(
      english
        .querySelector('[data-web-shell-mode-button]')
        ?.getAttribute('aria-label'),
    ).toBe('Approval mode');
    expect(
      chinese
        .querySelector('[data-web-shell-mode-button]')
        ?.getAttribute('aria-label'),
    ).toBe('审批模式');
  });
});

// 【補足】モデルピッカーにホスト（Web Shell を組み込むアプリ）が独自の内容を差し込む仕組み
// （model-picker の WebShellModelPickerMount: 対象 DOM と文脈を受け取り、update/dispose を返す関数）の検証。
// 行ごとのカスタム描画、ヘッダーへの描画、選択の取り消し、絞り込みやスコープ変更時の dispose（破棄）呼び出し、
// タッチ端末でボトムシート（画面下から出るパネル）として開くことなどを確認する。
// row() / open() / filter() / createRowMount() はピッカーの行取得・開く・検索・マウント関数作成の補助関数。
describe('ChatEditor model picker host content', () => {
  const modelA = { id: 'shared-model(openai)', label: 'Shared Model' };
  const modelB = { id: 'shared-model(anthropic)', label: 'Shared Model' };
  const scope = {
    sessionId: 'picker-session',
    workspaceCwd: '/picker-workspace',
    daemonBaseUrl: 'https://models.example/daemon/proxy',
  };

  function row(id: string) {
    const element = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-toolbar-popover] [data-model-id="${id}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  }

  function open(container: HTMLDivElement) {
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
        .click(),
    );
  }

  // A real coarse-pointer device matches both queries: the sheet's own query
  // and the raw pointer check the touch sizing is gated on. The file-level
  // afterEach never resets matchMedia, so every caller must restore.
  //
  // 日本語
  // 実際の粗いポインタ（タッチ）端末は両方のクエリに一致する: シート自身のクエリと、タッチ向けサイズ調整の条件となる
  // 生のポインタ判定。ファイル共通の afterEach は matchMedia を戻さないので、呼び出し側が毎回元に戻さなければならない。
  // 【補足】戻り値の関数を finally で呼んで matchMedia を「常に false」の状態へ戻す使い方をする。
  function mockCoarsePointerMedia({ coarse = true } = {}) {
    const media = vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches:
            query === MODEL_SHEET_QUERY ||
            (coarse && query === TOUCH_COMPOSER_QUERY),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    return () =>
      media.mockImplementation(
        () =>
          ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as MediaQueryList,
      );
  }

  function filter(query: string) {
    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(search, query);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function createRowMount() {
    const update = vi.fn<(context: WebShellModelPickerItemContext) => void>();
    const dispose = vi.fn();
    const mount = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerItemContext>
    >((target, context) => {
      const draw = (next: WebShellModelPickerItemContext) => {
        target.textContent = `Custom ${next.model.id}`;
      };
      draw(context);
      return {
        update(next) {
          draw(next);
          update(next);
        },
        dispose,
      };
    });
    return { mount, update, dispose };
  }

  // 生のモデル ID で一致させ、一致しない ID の行はネイティブ（既定）の描画のまま残すこと。
  it('matches raw model ids and preserves the native row for an unmatched id', () => {
    const { mount } = createRowMount();
    const unmatched = vi.fn(() => null);
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          displayContentByModelId: {
            [modelA.id]: mount,
            [modelA.label]: unmatched,
            'not-in-catalog': unmatched,
          },
        },
      },
    });
    open(container);
    expect(row(modelA.id).textContent).toContain(`Custom ${modelA.id}`);
    expect(row(modelA.id).hasAttribute('title')).toBe(false);
    expect(row(modelA.id).getAttribute('aria-label')).toBe(modelA.label);
    expect(row(modelB.id).textContent).toBe(modelB.label);
    expect(row(modelB.id).title).toBe(modelB.label);
    expect(unmatched).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-model-id="not-in-catalog"]'),
    ).toBeNull();
    expect(mount).toHaveBeenCalledTimes(1);
    expect(mount.mock.calls[0]![1]).toMatchObject({
      ...scope,
      currentModelId: modelA.id,
      model: { id: modelA.id, label: modelA.label, disabled: false },
      isSelected: true,
    });
    expect(mount.mock.calls[0]![1].rowElement).toBe(row(modelA.id));
  });

  // カスタムの利用不可行は無効のままにし、そのホバー処理の所有権をホストへ渡すこと。
  it('keeps custom unavailable rows disabled and gives their hover ownership to the host', () => {
    const { mount } = createRowMount();
    const originalTooltip = vi.fn(() => null);
    const onSelectModel = vi.fn();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA],
      unavailableModels: [{ ...modelB, tooltip: 'Subscription required' }],
      mountUnavailableModelTooltip: originalTooltip,
      onSelectModel,
      customization: {
        modelPicker: { displayContentByModelId: { [modelB.id]: mount } },
      },
    });
    open(container);
    const disabled = row(modelB.id);
    expect(disabled.getAttribute('aria-disabled')).toBe('true');
    expect(
      disabled.querySelector('[data-web-shell-unavailable-model-lock]'),
    ).not.toBeNull();
    expect(mount.mock.calls[0]![1]).toMatchObject({
      model: {
        id: modelB.id,
        disabled: true,
        tooltip: 'Subscription required',
      },
      isSelected: false,
    });
    act(() => {
      disabled.focus();
      disabled.click();
    });
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(originalTooltip).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-unavailable-model-tooltip]'),
    ).toBeNull();
  });

  // カスタム内容が描画を辞退（decline）/ 例外（throw）したとき（%s）、元の「利用不可」の説明を復元すること。
  it.each(['decline', 'throw'] as const)(
    'restores the original unavailable explanation when custom content %s',
    (result) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const mount = vi.fn<
          WebShellModelPickerMount<WebShellModelPickerItemContext>
        >(() => {
          if (result === 'throw') throw new Error('Custom content failed');
          return null;
        });
        const container = renderChatEditor({
          visibleToolbarActions: ['model'],
          currentModel: modelA.id,
          availableModels: [modelA],
          unavailableModels: [{ ...modelB, tooltip: 'Subscription required' }],
          customization: {
            modelPicker: { displayContentByModelId: { [modelB.id]: mount } },
          },
        });
        open(container);
        act(() => row(modelB.id).focus());
        expect(row(modelB.id).textContent).toContain(modelB.label);
        expect(
          document.querySelector('[data-web-shell-unavailable-model-tooltip]')
            ?.textContent,
        ).toContain('Subscription required');
        expect(mount).toHaveBeenCalledTimes(1);
      } finally {
        error.mockRestore();
      }
    },
  );

  // ホスト側のネイティブクリックの取り消しを尊重し、内容が外されたら選択状態を復元すること。
  it('honors host native click cancellation and restores selection when content is removed', () => {
    const onSelectModel = vi.fn();
    const dispose = vi.fn();
    const mount: WebShellModelPickerMount<WebShellModelPickerItemContext> = (
      target,
      context,
    ) => {
      target.textContent = 'Host display';
      const cancelClick = (event: Event) => event.preventDefault();
      context.rowElement.addEventListener('click', cancelClick);
      return {
        update() {},
        dispose() {
          context.rowElement.removeEventListener('click', cancelClick);
          dispose();
        },
      };
    };
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA],
      onSelectModel,
      customization: {
        modelPicker: { displayContentByModelId: { [modelA.id]: mount } },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    act(() => row(modelA.id).click());
    expect(onSelectModel).not.toHaveBeenCalled();
    rerenderChatEditor(container, { ...props, customization: {} });
    expect(dispose).toHaveBeenCalledTimes(1);
    act(() => row(modelA.id).click());
    expect(onSelectModel).toHaveBeenCalledWith(modelA.id);
  });

  // 安定した行ファクトリ（mount 関数）を、再マウントせずに update でマップと選択の変化に追従させること。
  it('updates a stable row factory for map and selection changes without remounting', () => {
    const { mount, update } = createRowMount();
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
      customization: {
        modelPicker: { displayContentByModelId: { [modelA.id]: mount } },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    const originalRow = row(modelA.id);
    rerenderChatEditor(container, {
      ...props,
      currentModel: modelB.id,
      customization: {
        modelPicker: { displayContentByModelId: { [modelA.id]: mount } },
      },
    });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(row(modelA.id)).toBe(originalRow);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        currentModelId: modelB.id,
        isSelected: false,
      }),
    );
  });

  // 絞り込みで消えた行は dispose し、行が戻ったりピッカーを開き直したりしたら新しくマウントすること。
  it('disposes filtered rows and mounts fresh content when they return or the picker reopens', () => {
    const first = { id: 'first-model', label: 'First Model' };
    const second = { id: 'second-model', label: 'Second Model' };
    const { mount, dispose } = createRowMount();
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: first.id,
      availableModels: [first, second],
      customization: {
        modelPicker: { displayContentByModelId: { [first.id]: mount } },
      },
    });
    open(container);
    filter('Second');
    expect(document.querySelector('[data-model-id="first-model"]')).toBeNull();
    expect(row(second.id)).not.toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
    filter('');
    expect(mount).toHaveBeenCalledTimes(2);
    open(container);
    expect(dispose).toHaveBeenCalledTimes(2);
    open(container);
    expect(mount).toHaveBeenCalledTimes(3);
  });

  // コンポーザーのスコープ（セッション/ワークスペース）が変わったら、古いヘッダーと行の内容を dispose すること。
  it('disposes old header and row content when the composer scope changes', () => {
    const content = createRowMount();
    const headerDispose = vi.fn();
    const mountHeader = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerContext>
    >(() => ({
      update() {},
      dispose: headerDispose,
    }));
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA],
      modelPickerScope: scope,
      customization: {
        modelPicker: {
          mountHeader,
          displayContentByModelId: { [modelA.id]: content.mount },
        },
      },
    };
    const container = renderChatEditor(props);
    open(container);
    rerenderChatEditor(container, {
      ...props,
      modelPickerScope: { ...scope, sessionId: 'next-session' },
    });
    expect(content.mount).toHaveBeenCalledTimes(2);
    expect(content.dispose).toHaveBeenCalledTimes(1);
    expect(mountHeader).toHaveBeenCalledTimes(2);
    expect(headerDispose).toHaveBeenCalledTimes(1);
    expect(mountHeader.mock.calls[1]![1].sessionId).toBe('next-session');
  });

  // ヘッダーを推論サブメニュー付きでマウントし、そのコンポーザーの選択だけに追従すること。
  it('mounts the header with the reasoning submenu and follows only its composer selection', () => {
    const update = vi.fn<(context: WebShellModelPickerContext) => void>();
    const mountHeader = vi.fn<
      WebShellModelPickerMount<WebShellModelPickerContext>
    >((target) => {
      target.dataset.testid = 'custom-model-header';
      target.textContent = 'Model promotion';
      return { update, dispose() {} };
    });
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
      modelPickerScope: scope,
      reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      customization: { modelPicker: { mountHeader } },
    };
    const container = renderChatEditor(props);
    open(container);
    expect(mountHeader).not.toHaveBeenCalled();
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-model-submenu-trigger]',
        )!
        .click(),
    );
    const header = document.querySelector(
      '[data-testid="custom-model-header"]',
    )!;
    expect(header.closest('[data-web-shell-model-submenu]')).not.toBeNull();
    const search = header
      .closest('[data-web-shell-model-submenu]')!
      .querySelector('input[type="search"]')!;
    expect(
      header.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(mountHeader.mock.calls[0]![1]).toMatchObject({
      ...scope,
      currentModelId: modelA.id,
    });

    rerenderChatEditor(container, { ...props, currentModel: modelB.id });
    expect(mountHeader).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ currentModelId: modelB.id }),
    );
    act(() => row(modelA.id).focus());
    expect(update.mock.lastCall?.[0].currentModelId).toBe(modelB.id);
  });

  // 粗いポインタ（タッチ）端末ではモデルピッカーをボトムシートとして開くこと。
  it('opens the model picker as a bottom sheet on coarse pointers', async () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const onSelectModel = vi.fn();
      const props: ChatEditorRenderProps = {
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB],
        onSelectModel,
        reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
      };
      const container = renderChatEditor(props);
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      expect(sheet).not.toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sheet.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(sheet.querySelector('input'));
      expect(
        document.querySelector('[data-web-shell-model-submenu]'),
      ).toBeNull();
      const sectionTrigger = sheet.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-submenu-trigger]',
      )!;
      act(() => sectionTrigger.click());
      const list = sheet.querySelector<HTMLElement>(
        '[data-web-shell-model-sheet-list]',
      )!;
      expect(list.contains(document.activeElement)).toBe(true);
      expect(
        sectionTrigger.compareDocumentPosition(list) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        sheet.querySelector(`[data-model-id="${modelA.id}"]`),
      ).not.toBeNull();
      expect(
        sheet.querySelector(`[data-model-id="${modelB.id}"]`),
      ).not.toBeNull();

      const search = sheet.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(search, 'anthropic');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(sheet.querySelector(`[data-model-id="${modelA.id}"]`)).toBeNull();
      expect(
        sheet.querySelector(`[data-model-id="${modelB.id}"]`),
      ).not.toBeNull();

      act(() =>
        sheet
          .querySelector<HTMLButtonElement>(`[data-model-id="${modelB.id}"]`)!
          .click(),
      );
      expect(onSelectModel).toHaveBeenCalledWith(modelB.id);
      expect(document.activeElement).toBe(sectionTrigger);
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();
      expect(
        sheet.querySelector('[data-web-shell-model-sheet-list]'),
      ).toBeNull();
      rerenderChatEditor(container, { ...props, modelControlsDisabled: true });
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();
      rerenderChatEditor(container, props);

      act(() => sectionTrigger.click());
      expect(
        sheet.querySelector<HTMLInputElement>('input[type="search"]')!.value,
      ).toBe('');
      expect(
        sheet.querySelector(`[data-model-id="${modelA.id}"]`),
      ).not.toBeNull();
      expect(
        sheet.querySelector(`[data-model-id="${modelB.id}"]`),
      ).not.toBeNull();
      act(() => {
        const search = sheet.querySelector<HTMLInputElement>(
          'input[type="search"]',
        )!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(search, 'anthropic');
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => sectionTrigger.click());
      expect(sheet.querySelector('[data-model-id]')).toBeNull();
      expect(document.activeElement).toBe(sectionTrigger);
      act(() => sectionTrigger.click());
      expect(
        sheet.querySelector<HTMLInputElement>('input[type="search"]')!.value,
      ).toBe('');
      expect(
        sheet.querySelector(`[data-model-id="${modelA.id}"]`),
      ).not.toBeNull();
      expect(
        sheet.querySelector(`[data-model-id="${modelB.id}"]`),
      ).not.toBeNull();
      act(() => sectionTrigger.click());
      expect(sheet.querySelector('[data-model-id]')).toBeNull();

      await act(async () => {
        sheet
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-model-sheet-done]',
          )!
          .click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.querySelector('[data-web-shell-model-sheet]')).toBeNull();
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(
          document.querySelector('[data-web-shell-model-button]'),
        );
      });
    } finally {
      restoreMedia();
    }
  });

  // シートの検索欄にタッチ向けの高さと 16px の最小文字サイズを与えること。
  it('gives the sheet search field a touch height and a 16px floor', () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB],
      });
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      expect(sheet).not.toBeNull();
      const search = sheet.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      expect(search).not.toBeNull();
      // Whole tokens, not substrings: 'md:h-11' contains 'h-11' but leaves
      // the phone at the primitive's h-8.
      //
      // 日本語
      // 部分文字列ではなくトークン単位で比較する: 'md:h-11' は 'h-11' を含むが、スマホ幅ではプリミティブ既定の h-8 のまま。
      const tokens = search.className.split(/\s+/);
      expect(tokens).toContain('h-11');
      // The shared Input shrinks to text-sm at md, which a landscape tablet
      // still matches; iOS zooms the page below 16px.
      //
      // 日本語
      // 共通の Input は md 以上で text-sm に縮むが、横向きタブレットもそれに一致する。iOS は 16px 未満の入力欄で
      // ページを自動拡大（ズーム）してしまうため、16px を下限にする必要がある。
      expect(tokens).toContain('md:text-base');
      expect(search.getAttribute('autocapitalize')).toBe('off');
      expect(search.getAttribute('autocorrect')).toBe('off');
      expect(search.getAttribute('enterkeyhint')).toBe('search');
      expect(search.getAttribute('spellcheck')).toBe('false');
    } finally {
      restoreMedia();
    }
  });

  // デスクトップのポップオーバーの検索欄は既定サイズのままにすること。
  it('leaves the desktop popover search field at its default size', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['model'],
      currentModel: modelA.id,
      availableModels: [modelA, modelB],
    });
    open(container);
    const search = document.querySelector<HTMLInputElement>(
      '[data-web-shell-toolbar-popover] input[type="search"]',
    )!;
    expect(search).not.toBeNull();
    const tokens = search.className.split(/\s+/);
    expect(tokens).not.toContain('h-11');
    expect(tokens).not.toContain('md:text-base');
    expect(search.getAttribute('enterkeyhint')).toBeNull();
  });

  // 狭いデスクトップ窓でシートが代わりに出る場合は、コンパクトな入力欄のままにすること。
  it('keeps the compact field when the sheet stands in for a narrow desktop window', () => {
    // MODEL_SHEET_QUERY also matches (max-width: 639px), so a mouse-driven
    // narrow window gets the sheet without being a touch device.
    //
    // 日本語
    // MODEL_SHEET_QUERY は (max-width: 639px) にも一致するので、マウス操作の狭い窓でもタッチ端末でないままシートになる。
    const restoreMedia = mockCoarsePointerMedia({ coarse: false });
    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB],
      });
      open(container);
      const sheet = document.querySelector('[data-web-shell-model-sheet]')!;
      expect(sheet).not.toBeNull();
      const search = sheet.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      const tokens = search.className.split(/\s+/);
      expect(tokens).not.toContain('h-11');
      expect(tokens).not.toContain('md:text-base');
      expect(search.getAttribute('enterkeyhint')).toBeNull();
      expect(search.getAttribute('spellcheck')).toBeNull();
    } finally {
      restoreMedia();
    }
  });

  // タッチ端末でも、モード選択はポップオーバーのままにすること。
  it('keeps the mode picker as a popover on coarse pointers', () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const container = renderChatEditor({
        visibleToolbarActions: ['approvalMode'],
        currentMode: 'default',
        availableModes: ['default', 'auto-edit'],
      });
      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-mode-button]')!
          .click(),
      );
      expect(document.querySelector('[data-web-shell-model-sheet]')).toBeNull();
      expect(
        document.querySelector('[data-web-shell-mode-popover]'),
      ).not.toBeNull();
    } finally {
      restoreMedia();
    }
  });

  // ホストのオーバーレイ（重ねて表示される部品）を操作しても、ボトムシートを開いたままにすること。
  it('keeps the bottom sheet open when interacting with host overlays', async () => {
    const restoreMedia = mockCoarsePointerMedia();
    try {
      const hostAction = vi.fn();
      const mountHeader = vi.fn<
        WebShellModelPickerMount<WebShellModelPickerContext>
      >((target, context) => {
        const button = document.createElement('button');
        button.textContent = 'Host overlay action';
        button.addEventListener('click', hostAction);
        context.overlayContainer.append(button);
        return { update() {}, dispose() {} };
      });
      const container = renderChatEditor({
        visibleToolbarActions: ['model'],
        currentModel: modelA.id,
        availableModels: [modelA, modelB],
        reasoning: { enabled: true, effort: 'high', efforts: ['low', 'high'] },
        customization: { modelPicker: { mountHeader } },
      });
      open(container);
      act(() =>
        document
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-model-submenu-trigger]',
          )!
          .click(),
      );
      const overlayRoot = document.querySelector<HTMLElement>(
        '[data-web-shell-model-picker-overlays]',
      )!;
      expect(overlayRoot.style.pointerEvents).toBe('auto');
      const overlayButton =
        overlayRoot.querySelector<HTMLButtonElement>('button')!;
      expect(overlayButton).not.toBeNull();

      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => overlayButton.dispatchEvent(escapeEvent));
      expect(escapeEvent.defaultPrevented).toBe(true);
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();

      act(() =>
        overlayButton.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            button: 0,
            cancelable: true,
          }),
        ),
      );
      act(() =>
        overlayButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        ),
      );
      expect(hostAction).toHaveBeenCalledTimes(1);
      expect(
        document.querySelector('[data-web-shell-model-sheet]'),
      ).not.toBeNull();

      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-model-sheet]',
      )!;
      act(() =>
        sheet.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-web-shell-model-sheet]'),
        ).toBeNull();
      });

      act(() =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-model-button]')!
          .click(),
      );
      act(() =>
        document
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-model-submenu-trigger]',
          )!
          .click(),
      );
      const backdrop = document.querySelector<HTMLElement>(
        '[data-slot="drawer-overlay"]',
      )!;
      act(() => {
        backdrop.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            button: 0,
            cancelable: true,
          }),
        );
        backdrop.dispatchEvent(
          new MouseEvent('click', { bubbles: true, button: 0 }),
        );
      });
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-web-shell-model-sheet]'),
        ).toBeNull();
      });
    } finally {
      restoreMedia();
    }
  });
});

// 【補足】スラッシュコマンド（"/" で始まるコマンド）入力時の補完メニューの検証。
// composerCoreState.slashMenu に補完候補を入れて「メニューが開いた状態」を作り、Skill（スキル）や
// Extension（拡張機能が提供するコマンド。"拡張名:コマンド名" 形式）の表示、ホバー時の詳細、
// 読み込み中・失敗時の状態表示、shadcn の Popover 部品を使っていることを確認する。
describe('ChatEditor slash command popovers', () => {
  // スラッシュメニューには Skill 名だけを表示し、ホバー詳細で Extension 名を強調すること（$source の場合）。
  it.each([
    { source: 'plugin-command', extensionName: undefined },
    { source: 'skill', extensionName: 'suite' },
  ])(
    'shows only the Skill name in the slash menu and highlights the Extension in the hover detail for $source',
    ({ source, extensionName }) => {
      const name = 'suite:rust:chat';
      composerCoreState.slashMenu = {
        kind: 'command',
        from: 0,
        to: 1,
        query: '',
        selectedIndex: 0,
        items: [
          { id: name, label: `/${name}`, apply: `/${name} `, detail: 'Chat' },
        ],
      };
      renderChatEditor({
        commands: [{ name, description: 'Chat', source }],
        skills: [{ name, description: 'Chat', extensionName }],
      });
      const option = document.querySelector(
        '[data-web-shell-slash-menu] [role="option"]',
      );
      const commandLabel = option?.querySelector(`.${styles.slashCommand}`);
      expect(commandLabel?.textContent).toBe('/rust:chat');
      expect(option?.textContent).not.toContain('suite:');
      act(() =>
        option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
      );
      const detail = document.querySelector('[data-web-shell-slash-detail]');
      expect(detail?.firstElementChild?.children[0]?.textContent).toBe(
        'rust:chat',
      );
      const extensionRow = detail?.querySelector(
        `.${styles.slashDetailExtension}`,
      );
      expect(extensionRow).not.toBeNull();
      expect(extensionRow?.classList.contains(styles.slashDetailText)).toBe(
        false,
      );
      expect(
        extensionRow?.querySelector(`.${styles.slashDetailExtensionLabel}`)
          ?.textContent,
      ).toBe('Extension');
      expect(
        extensionRow?.querySelector(`.${styles.slashDetailExtensionName}`)
          ?.textContent,
      ).toBe('suite');
      expect(
        detail?.querySelector(`.${styles.slashDetailText}`)?.textContent,
      ).toBe('Chat');
    },
  );

  // 説明文の無い Extension の Skill でもホバー詳細を表示すること。
  it('shows the hover detail for an Extension Skill without a description', () => {
    const name = 'suite:rust:chat';
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [{ id: name, label: `/${name}`, apply: `/${name} ` }],
    };
    renderChatEditor({
      commands: [{ name, description: '', source: 'skill' }],
      skills: [{ name, description: '', extensionName: 'suite' }],
    });
    const option = document.querySelector(
      '[data-web-shell-slash-menu] [role="option"]',
    );
    expect(option?.querySelector(`.${styles.slashCommand}`)?.textContent).toBe(
      '/rust:chat',
    );
    act(() =>
      option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    const detail = document.querySelector('[data-web-shell-slash-detail]');
    expect(
      detail?.querySelector(`.${styles.slashDetailCommand}`)?.textContent,
    ).toBe('rust:chat');
    expect(
      detail?.querySelector(`.${styles.slashDetailExtensionName}`)?.textContent,
    ).toBe('suite');
    expect(detail?.querySelector(`.${styles.slashDetailText}`)).toBeNull();
  });

  // /skills のサブコマンド行では Extension の接頭辞を取り除き、他のサブコマンドはそのままにすること。
  it('strips the Extension prefix in /skills subcommand rows while leaving other subcommands intact', () => {
    const name = 'suite:rust:chat';
    composerCoreState.slashMenu = {
      kind: 'subcommand',
      from: 0,
      to: 8,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: `/skills ${name}`,
          label: name,
          apply: `/skills ${name} `,
          detail: 'Chat',
          type: 'skill',
        },
        {
          id: name,
          label: name,
          apply: `/other ${name} `,
          detail: 'Plain subcommand',
        },
      ],
    };
    renderChatEditor({
      commands: [{ name, description: 'Chat', source: 'skill' }],
      skills: [{ name, description: 'Chat', extensionName: 'suite' }],
    });
    const options = document.querySelectorAll(
      '[data-web-shell-slash-menu] [role="option"]',
    );
    expect(
      options[0]?.querySelector(`.${styles.slashCommand}`)?.textContent,
    ).toBe('rust:chat');
    expect(
      options[1]?.querySelector(`.${styles.slashCommand}`)?.textContent,
    ).toBe(name);

    act(() =>
      options[0]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    const detail = document.querySelector('[data-web-shell-slash-detail]');
    expect(
      detail?.querySelector(`.${styles.slashDetailCommand}`)?.textContent,
    ).toBe('rust:chat');
    expect(
      detail?.querySelector(`.${styles.slashDetailExtensionName}`)?.textContent,
    ).toBe('suite');

    act(() =>
      options[1]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    expect(
      detail?.querySelector(`.${styles.slashDetailCommand}`)?.textContent,
    ).toBe(name);
    expect(detail?.querySelector(`.${styles.slashDetailExtension}`)).toBeNull();
  });

  // Extension を持たないコロン入りの名前はそのまま保つこと（Skill かどうか: %s）。
  it.each([true, false])(
    'preserves colon names without an Extension (Skill: %s)',
    (isSkill) => {
      const name = 'analysis:report';
      composerCoreState.slashMenu = {
        kind: 'command',
        from: 0,
        to: 1,
        query: '',
        selectedIndex: 0,
        items: [
          { id: name, label: `/${name}`, apply: `/${name} `, detail: 'Report' },
        ],
      };
      renderChatEditor({
        commands: [
          {
            name,
            description: 'Report',
            source: isSkill ? 'skill-dir-command' : 'plugin-command',
          },
        ],
        skills: isSkill ? [{ name, description: 'Report' }] : [],
      });
      const option = document.querySelector(
        '[data-web-shell-slash-menu] [role="option"]',
      );
      expect(
        option?.querySelector(`.${styles.slashCommand}`)?.textContent,
      ).toBe(`/${name}`);
      act(() =>
        option?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
      );
      const detail = document.querySelector('[data-web-shell-slash-detail]');
      expect(detail?.firstElementChild?.children[0]?.textContent).toBe(
        isSkill ? name : `/${name}`,
      );
      expect(
        detail?.querySelector(`.${styles.slashDetailExtension}`),
      ).toBeNull();
      expect(detail?.textContent).not.toContain('Extension');
    },
  );

  // ローカルコマンドで埋まったメニューには Skill の状態メッセージを出さないこと。
  it('keeps Skill status messages out of populated local command menus', () => {
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 3,
      query: 'th',
      selectedIndex: 0,
      items: [{ id: 'theme', label: '/theme', apply: '/theme ' }],
    };
    const container = renderChatEditor({ skillsLoading: true });
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).toContain('/theme');
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).not.toContain('Loading skills...');
    rerenderChatEditor(container, { skillsLoadError: true });
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).not.toContain('Failed to load results');
  });

  // スラッシュ候補が開いたら Skill 一覧を要求し、読み込み中と失敗の状態を表示すること。
  it('requests Skills when slash suggestions open and shows loading and failure states', () => {
    const onSkillsOpenChange = vi.fn();
    const props = { onSkillsOpenChange, skillsLoading: true };
    const container = renderChatEditor(props);
    expect(onSkillsOpenChange).not.toHaveBeenCalledWith(true);
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 7,
      query: 'review',
      selectedIndex: 0,
      items: [],
    };
    rerenderChatEditor(container, props);
    expect(onSkillsOpenChange).toHaveBeenLastCalledWith(true);
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).toContain('Loading...');
    expect(
      document
        .querySelector('[data-web-shell-slash-menu]')
        ?.getAttribute('role'),
    ).toBeNull();
    rerenderChatEditor(container, {
      ...props,
      skillsLoading: false,
      skillsLoadError: true,
    });
    expect(
      document.querySelector('[data-web-shell-slash-menu]')?.textContent,
    ).toContain('Failed to load results');
    rerenderChatEditor(container, { onSkillsOpenChange, skillsLoaded: false });
    expect(
      document.querySelector('[data-web-shell-slash-menu] [role="status"]'),
    ).toBeNull();
    // A settled catalog renders no status row: the composed app closes an
    // empty panel via allowEmptySlashMenu, so a "no results" arm would only
    // ever flash for one frame.
    //
    // 日本語
    // 読み込みが完了した一覧では状態行を描画しない: 組み立てられたアプリは allowEmptySlashMenu で空のパネルを閉じるので、
    // 「結果なし」の表示を作っても 1 フレームだけちらつくだけになる。
    rerenderChatEditor(container, { onSkillsOpenChange, skillsLoaded: true });
    expect(
      document.querySelector('[data-web-shell-slash-menu] [role="status"]'),
    ).toBeNull();
    composerCoreState.slashMenu = null;
    rerenderChatEditor(container, props);
    expect(onSkillsOpenChange).toHaveBeenLastCalledWith(false);
  });

  // コマンドパネルとホバー詳細に shadcn の Popover を使うこと。
  it('uses shadcn popovers for the command panel and hover detail', () => {
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: 'help',
          label: '/help',
          apply: '/help',
          detail: 'Show available commands',
          section: 'Commands',
        },
        {
          id: 'history-collapse',
          label: '/history collapse-on-resume',
          apply: '/history collapse-on-resume',
          section: 'Commands',
        },
      ],
    };

    renderChatEditor({ visibleToolbarActions: [] });

    const panel = document.querySelector('[data-web-shell-slash-menu]');
    expect(panel?.getAttribute('data-slot')).toBe('popover-content');
    expect(
      panel
        ?.querySelectorAll('[role="option"]')[1]
        ?.hasAttribute('data-has-description'),
    ).toBe(false);

    const composingEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => document.body.dispatchEvent(composingEscape));
    expect(composingEscape.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-web-shell-slash-menu]')).toBe(panel);

    const command = panel?.querySelector<HTMLButtonElement>('[role="option"]');
    act(() => {
      command?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const detail = document.querySelector('[data-web-shell-slash-detail]');
    expect(detail?.getAttribute('data-slot')).toBe('popover-content');
    expect(detail?.textContent).toContain('Show available commands');

    act(() => {
      detail?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(composerCoreState.closeSlashMenu).not.toHaveBeenCalled();
  });
});

// 【補足】モバイル（タッチ端末）用コンポーザーの操作の検証。CodeMirror の代わりに textarea を使う
// MobileComposerBackend（mobileComposer() で composerCoreState に設定）が有効な状態で、送信/停止ボタン、
// 追加ドロワー、入力履歴、シェルモード、スラッシュメニュー、展開エディタ、画面キーボードの開閉、
// フォローアップ提案チップ、編集キー行（矢印キー等）などを検証する。
// iOS の「タップで textarea が blur → mousedown → click」の順序などタッチ特有の事情への対策が多い。
describe('ChatEditor mobile composer actions', () => {
  function mobileComposer(value = ''): MobileComposerBackend {
    const backend = {
      textareaRef: createRef<HTMLTextAreaElement>(),
      expandedTextareaRef: createRef<HTMLTextAreaElement>(),
      value,
      onChange: vi.fn(),
      onBlur: vi.fn(),
      placeholder: 'Ask anything',
    };
    composerCoreState.mobileComposer = backend;
    return backend;
  }

  async function clickButton(label: string) {
    const button = Array.from(document.querySelectorAll('button')).find(
      (candidate) =>
        candidate.textContent === label ||
        candidate.getAttribute('aria-label') === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
  }

  // 送信ボタンが、クリックより前にモバイルエディタを blur させない（キーボードを閉じない）こと。
  it('keeps Send from blurring the mobile editor before its click', () => {
    const backend = mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    act(() => backend.textareaRef.current!.focus());
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      send.dispatchEvent(new Event('touchstart', { bubbles: true }));
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(backend.textareaRef.current);
    expect(backend.onBlur).not.toHaveBeenCalled();
    act(() => send.click());
    expect(composerCoreState.submitText).toHaveBeenCalledOnce();
  });

  // モバイルの停止ボタンのタッチ押下も、送信ボタンと同じ方法でガードすること。
  it('guards the mobile Stop touch-down the same way as Send', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({ isRunning: true, onCancel });
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    );
    expect(stop).not.toBeNull();
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      stop!.dispatchEvent(new Event('touchstart', { bubbles: true }));
      stop!.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
    act(() => stop!.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  // デスクトップの送信ボタンの mousedown は preventDefault せず、外側クリックでの閉じる処理が働くようにすること。
  it('leaves the desktop Send mousedown unprevented so outside clicks still close', () => {
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      send.dispatchEvent(mouseDown);
    });

    // The history-search panel closes on an unprevented window `mousedown`;
    // preventing a desktop click on Send would leave the panel open over the
    // just-cleared editor and restore the sent draft on the next click.
    //
    // 日本語
    // 履歴検索パネルは、preventDefault されていない window の `mousedown` で閉じる。デスクトップの送信クリックを
    // preventDefault すると、パネルがクリア済みのエディタの上に残り、次のクリックで送信済みの下書きを復元してしまう。
    expect(mouseDown.defaultPrevented).toBe(false);
  });

  // モバイル用バックエンドが有効でも、マウスでの送信クリックは preventDefault しないこと。
  it('leaves a mouse click on Send unprevented while the mobile backend is active', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    // The guard keys on the pointer, not `core.mobileComposer`: a mouse press
    // must reach the history-search panel's window `mousedown` outside handler
    // unprevented, or that panel survives over the just-sent draft.
    //
    // 日本語
    // ガードは `core.mobileComposer` ではなくポインタの種類で判定する。マウスの押下は、履歴検索パネルの window
    // `mousedown` 外側クリック処理に preventDefault されずに届かなければならない。さもないとパネルが送信済みの下書きの上に残る。
    act(() => {
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(false);
  });

  // 押下が本物のマウスポインタから始まったら、タッチフラグを解除すること。
  it('clears the touch flag when the press starts from a real mouse pointer', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const pointerDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(pointerDown, 'pointerType', { value: 'mouse' });
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    // A hybrid device sends `pointerdown` for the mouse press that follows a
    // touch press; that writer is the only one clearing the flag, so without
    // it this `mousedown` stays prevented and the history-search outside
    // handler bails, leaving the panel over the sent draft.
    //
    // 日本語
    // ハイブリッド端末（タッチとマウスの両方を持つ）は、タッチ押下の後に続くマウス押下で `pointerdown` を送る。
    // フラグを解除するのはその処理だけなので、それが無いとこの `mousedown` は preventDefault されたままになり、
    // 履歴検索の外側クリック処理が途中で抜けて、パネルが送信済みの下書きの上に残ってしまう。
    act(() => {
      send.dispatchEvent(new Event('touchstart', { bubbles: true }));
      send.dispatchEvent(pointerDown);
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(false);
  });

  // タッチポインタの押下をタッチとして記録し、その mousedown が preventDefault されたままになること。
  it('marks a touch pointer press as touch so its mousedown stays prevented', () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    const container = renderChatEditor({});
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const pointerDown = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperty(pointerDown, 'pointerType', { value: 'touch' });
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });

    act(() => {
      send.dispatchEvent(pointerDown);
      send.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
  });

  // 疑似的なキーボードキー入力を使わずに、追加ドロワーから履歴を開くこと。
  it('opens history from the add drawer without simulated keyboard keys', async () => {
    mobileComposer();
    renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]'),
    ).not.toBeNull();
    expect(document.querySelector('[aria-label="more actions"]')).toBeNull();
    expect(
      Array.from(document.querySelectorAll('button')).some((button) =>
        ['Tab', 'Esc', '←', '→'].includes(button.textContent ?? ''),
      ),
    ).toBe(false);
    const drawer = document.querySelector('[data-web-shell-mobile-add-menu]')!;
    const historyRow = Array.from(drawer.querySelectorAll('button')).find(
      (button) => button.textContent === 'Input history',
    )!;
    await act(async () => {
      historyRow.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(composerCoreState.openHistorySearch).toHaveBeenCalledOnce();
  });

  // ＋メニューがツールバーを占めていても、入力履歴にはワンタップで届くこと。
  it('keeps Input history one tap away when the add menu owns the toolbar', async () => {
    mobileComposer();
    const container = renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    const history = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-history]',
    )!;
    expect(history.getAttribute('aria-label')).toBe('Input history');
    expect(
      history.closest('[data-web-shell-mobile-editing-keys]'),
    ).not.toBeNull();
    await act(async () => {
      history.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(composerCoreState.openHistorySearch).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
  });

  // ＋メニューが無いときは、入力履歴の操作を 1 つだけ描画し、ツールバー側に重複させないこと。
  it('renders one Input history control, not a toolbar copy, without the add menu', () => {
    mobileComposer();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    const controls = container.querySelectorAll(
      'button[aria-label="Input history"]',
    );
    expect(controls).toHaveLength(1);
    expect(
      controls[0]!.closest('[data-web-shell-mobile-editing-keys]'),
    ).not.toBeNull();
  });

  // Managed ではモバイルの Shell 項目を隠し、通常の既定ではそのまま残すこと。
  it('hides the mobile Shell entry for Managed while retaining the ordinary default', () => {
    mobileComposer();
    const container = renderChatEditor({
      visibleToolbarActions: [],
      shellModeEnabled: false,
    });
    expect(
      container.querySelector('[data-web-shell-mobile-editing-actions]'),
    ).not.toBeNull();
    const shellButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Shell mode"]',
      );
    expect(shellButton()).toBeNull();
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(shellButton()).not.toBeNull();
    expect(
      shellButton()!.closest('[data-web-shell-mobile-editing-actions]'),
    ).toBe(null);
  });

  // ドロワーから Shell モードに入った後、コンポーザーへフォーカスを戻すこと。
  it('returns focus to the composer after entering Shell from the drawer', async () => {
    mobileComposer('draft');
    renderChatEditor({ visibleToolbarActions: ['addMenu'] });
    await clickButton('Add to message');
    composerCoreState.focus.mockClear();
    await clickButton('Shell mode');
    expect(composerCoreState.toggleShellMode).toHaveBeenCalledOnce();
    expect(composerCoreState.focus).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]'),
    ).toBeNull();
  });

  // モバイルのスラッシュメニューを縦積みレイアウトで描画し、iOS のタッチ blur を挟んでもクリックで確定でき、
  // 展開・キーボード非表示・＋メニューで閉じること。
  it('renders mobile slash menu with stacked layout, accepts on click across iOS touch-blur, and closes on expand/hide/add', async () => {
    const backend = mobileComposer('/ver');
    composerCoreState.slashMenu = {
      kind: 'command',
      query: 'ver',
      from: 0,
      to: 4,
      selectedIndex: 0,
      items: [
        {
          id: 'verify-pr',
          label: '/verify-pr',
          apply: '/verify-pr ',
          type: 'skill',
          category: 'skill',
          section: 'Skills',
          detail: 'Verify a pull request',
        },
      ],
    };
    const container = renderChatEditor({
      visibleToolbarActions: ['addMenu'],
      skills: [{ name: 'verify-pr', description: 'Verify a pull request' }],
    });

    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-slash-menu]',
    );
    expect(panel).not.toBeNull();
    expect(panel?.hasAttribute('data-web-shell-mobile-slash-menu')).toBe(true);
    expect(panel?.hasAttribute('data-web-shell-compact-overlay')).toBe(true);

    const option = panel!.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(option.textContent).toContain('/verify-pr');

    // Touch hover must not spawn desktop detail popovers on mobile.
    // タッチのホバーで、デスクトップ用の詳細ポップオーバーを出してはならない。
    act(() => {
      option.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(document.querySelector('[data-web-shell-slash-detail]')).toBeNull();

    // Simulate iOS tap: touchstart -> touchend -> textarea blur(relatedTarget: null) -> mousedown -> click.
    // iOS のタップを再現する: touchstart → touchend → textarea の blur（relatedTarget: null）→ mousedown → click。
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    act(() => {
      option.dispatchEvent(new Event('touchstart', { bubbles: true }));
      option.dispatchEvent(new Event('touchend', { bubbles: true }));
    });
    act(() => {
      textarea.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(backend.onBlur).toHaveBeenCalledWith(expect.anything(), {
      keepSlashMenu: true,
    });

    // mousedown preserves focus without prematurely accepting before click.
    // mousedown ではフォーカスを保つだけで、click より前に早まって確定してはならない。
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      option.dispatchEvent(mouseDown);
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(composerCoreState.acceptSlashCompletion).not.toHaveBeenCalled();

    act(() => {
      option.click();
    });
    expect(composerCoreState.acceptSlashCompletion).toHaveBeenCalledWith(
      0,
      true,
    );

    // Hiding the keyboard closes an open slash menu even right after panel touch.
    // キーボードを隠すと、パネルを触った直後でも開いているスラッシュメニューを閉じる。
    act(() => {
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    act(() => {
      option.dispatchEvent(new Event('touchstart', { bubbles: true }));
      option.dispatchEvent(new Event('touchend', { bubbles: true }));
    });
    composerCoreState.closeSlashMenu.mockClear();
    await clickButton('Hide keyboard');
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();

    // Expanding the mobile editor or opening AddMenu closes an open slash menu.
    // モバイルエディタを展開するか＋メニュー（AddMenu）を開くと、開いているスラッシュメニューを閉じる。
    composerCoreState.closeSlashMenu.mockClear();
    await clickButton('Expand editor');
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();
    await clickButton('Done');

    composerCoreState.closeSlashMenu.mockClear();
    await clickButton('Add to message');
    expect(composerCoreState.closeSlashMenu).toHaveBeenCalled();
  });

  // visualViewport（画面キーボードを除いた見えている領域）を使い、モバイルのスラッシュパネルの最大高さを
  // コンポーザーより上の見えている余白までに制限すること。
  it('caps mobile slash panel max-height to visible room above composer using visualViewport', () => {
    mobileComposer('/');
    composerCoreState.slashMenu = {
      kind: 'command',
      query: '',
      from: 0,
      to: 1,
      selectedIndex: 0,
      items: [
        {
          id: 'verify-pr',
          label: '/verify-pr',
          apply: '/verify-pr ',
          type: 'skill',
          category: 'skill',
          section: 'Skills',
          detail: 'Verify a pull request',
        },
      ],
    };

    const listeners = new Map<string, Set<EventListener>>();
    const fakeVisualViewport = {
      height: 400,
      offsetTop: 300,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const originalVisualViewport = Object.getOwnPropertyDescriptor(
      window,
      'visualViewport',
    );
    const originalGetBoundingClientRect =
      HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: fakeVisualViewport,
    });
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute('data-web-shell-composer-surface')) {
        return {
          top: 600,
          bottom: 680,
          left: 12,
          right: 378,
          width: 366,
          height: 80,
          x: 12,
          y: 600,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };

    try {
      renderChatEditor({ visibleToolbarActions: ['addMenu'] });
      const panelInner = document.querySelector<HTMLElement>(
        '[data-web-shell-slash-menu] > div',
      );
      expect(
        panelInner?.style.getPropertyValue('--slash-panel-viewport-max-height'),
      ).toBe('276px');

      fakeVisualViewport.offsetTop = 360;
      act(() => {
        for (const fn of listeners.get('resize') ?? []) {
          fn(new Event('resize'));
        }
      });
      expect(
        panelInner?.style.getPropertyValue('--slash-panel-viewport-max-height'),
      ).toBe('216px');
    } finally {
      HTMLElement.prototype.getBoundingClientRect =
        originalGetBoundingClientRect;
      if (originalVisualViewport) {
        Object.defineProperty(window, 'visualViewport', originalVisualViewport);
      } else {
        Reflect.deleteProperty(window, 'visualViewport');
      }
    }
  });

  // 移行した残りのボタンでも mousedown の既定動作を preventDefault すること。
  it('prevents mousedown default on the remaining migrated buttons', async () => {
    mobileComposer('draft');
    renderChatEditor({ visibleToolbarActions: [] });

    expect(
      document
        .querySelector('[data-web-shell-mobile-editing-actions]')!
        .querySelectorAll('button'),
    ).toHaveLength(7);
    const historyButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Input history"]',
    )!;
    const shellButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Shell mode"]',
    )!;
    expect(
      historyButton.closest('[data-web-shell-mobile-editing-actions]'),
    ).not.toBeNull();
    expect(
      shellButton.closest('[data-web-shell-mobile-editing-actions]'),
    ).toBeNull();

    const expectMousedownPrevented = (button: HTMLButtonElement) => {
      const pointerDown = new Event('pointerdown', {
        bubbles: true,
        cancelable: true,
      });
      button.dispatchEvent(pointerDown);
      expect(pointerDown.defaultPrevented).toBe(false);
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      button.dispatchEvent(mouseDown);
      expect(mouseDown.defaultPrevented).toBe(true);
    };

    expectMousedownPrevented(historyButton);
    expectMousedownPrevented(shellButton);

    await clickButton('Expand editor');
    expectMousedownPrevented(
      document.querySelector<HTMLButtonElement>(
        '[data-web-shell-expanded-editor] [aria-label="Hide keyboard"]',
      )!,
    );
  });

  // コンポーザーが無効なときは編集行の操作を無効にすること。
  it('disables the editing row actions when the composer is disabled', () => {
    mobileComposer('draft');
    const container = renderChatEditor({ disabled: true });
    for (const label of ['Input history', 'Expand editor']) {
      const button = container.querySelector<HTMLButtonElement>(
        `[aria-label="${label}"]`,
      )!;
      expect(button.disabled).toBe(true);
      act(() => button.click());
    }
    expect(composerCoreState.openHistorySearch).not.toHaveBeenCalled();
  });

  // ＋メニューをオプトインしなくても、シェルと履歴の操作を保つこと: %j
  it.each([['approvalMode', 'model'], ['commands']] as const)(
    'preserves shell and history without add opt-in: %j',
    async (...actions) => {
      mobileComposer();
      renderChatEditor({ visibleToolbarActions: actions });
      await clickButton('Input history');
      await clickButton('Shell mode');
      expect(composerCoreState.openHistorySearch).toHaveBeenCalledOnce();
      expect(composerCoreState.toggleShellMode).toHaveBeenCalledOnce();
      expect(
        document.querySelector('[aria-label="Add to message"]'),
      ).toBeNull();
    },
  );

  // 添付を出さずに「コマンドのみ」を開き、シェルモードではそれを隠すこと。
  it('opens commands-only without exposing attachments and hides it in shell mode', async () => {
    mobileComposer();
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['commands'],
      commands: [{ name: 'goal', description: 'Set a goal' }],
    };
    const container = renderChatEditor(props);
    await clickButton('All commands');
    const drawer = document.querySelector('[data-web-shell-mobile-add-menu]')!;
    expect(drawer.textContent).toContain('/goal');
    expect(drawer.textContent).not.toContain('Photos');
    await clickButton('close');
    composerCoreState.shellMode = true;
    rerenderChatEditor(container, props);
    expect(
      document.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();
  });

  // 無効な下書きを送信したり、シェルモードを抜けたりできないこと。
  it('cannot submit a disabled draft or exit shell', async () => {
    mobileComposer('draft');
    composerCoreState.hasContent = true;
    composerCoreState.shellMode = true;
    const container = renderChatEditor({ disabled: true });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!.disabled,
    ).toBe(true);
    await clickButton('Exit Shell');
    expect(composerCoreState.toggleShellMode).not.toHaveBeenCalled();
  });

  // 下書きが空のときも展開エディタからも停止でき、送信はしないこと。
  it('stops with an empty draft and from the expanded editor without submitting', async () => {
    mobileComposer();
    const onCancel = vi.fn();
    const container = renderChatEditor({ isRunning: true, onCancel });
    expect(
      container.querySelector('[data-web-shell-composer-stop]'),
    ).toBeNull();
    await clickButton('Stop');
    expect(onCancel).toHaveBeenCalledOnce();
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
    await clickButton('Expand editor');
    const stop = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-expanded-editor] button',
      ),
    ].find((b) => b.textContent === 'Stop')!;
    act(() => stop.click());
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(composerCoreState.submitText).not.toHaveBeenCalled();

    // The expanded Stop must survive submit finalization too — while the
    // modal is open it is the only reachable stop control.
    //
    // 日本語
    // 展開エディタの停止ボタンは送信ファイナライズ中も残らなければならない。モーダルが開いている間は、それが唯一押せる停止操作だから。
    composerCoreState.submitPreparing = true;
    rerenderChatEditor(container, { isRunning: true, onCancel });
    const stopDuringFlush = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-expanded-editor] button',
      ),
    ].find((b) => b.textContent === 'Stop')!;
    expect(stopDuringFlush.disabled).toBe(false);
    act(() => stopDuringFlush.click());
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  // モバイルでも、要求されたコンテキスト操作（ワークスペース/Git）を保持すること: %j
  it.each([
    { tokenCount: 10, contextWindow: 100 },
    { contextUsageAlwaysVisible: true },
  ])('retains the requested context control on mobile: %j', (props) => {
    mobileComposer();
    const container = renderChatEditor({
      ...props,
      visibleToolbarActions: ['contextUsage'],
    });
    expect(
      container.querySelector('[data-web-shell-context-usage]'),
    ).not.toBeNull();
  });

  // サービス側が持つ Git 操作部品を、モバイルのコンテキスト行に 1 回だけ表示すること。
  it('keeps the service-owned Git control once in the mobile context row', () => {
    mobileComposer();
    const container = renderChatEditor({
      contextChipPlacement: 'below',
      gitContextControl: <button type="button">Managed worktree</button>,
      visibleToolbarActions: [],
    });
    const row = container.querySelector('[class*="mobileContextRow"]')!;
    expect(row.textContent).toContain('Managed worktree');
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Managed worktree',
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-web-shell-composer-context-row]'),
    ).toBeNull();
  });

  // 展開編集は、その持ち主（セッション・cwd）が変わったり無効になったりしたときだけ閉じること: %j
  it.each([{ sessionId: 'b' }, { atWorkspaceCwd: '/b' }, { disabled: true }])(
    'closes expanded editing only when its owner changes: %j',
    async (change) => {
      const backend = mobileComposer('draft');
      const props = { sessionId: 'a', atWorkspaceCwd: '/a' };
      const container = renderChatEditor(props);
      await clickButton('Expand editor');
      rerenderChatEditor(container, { ...props, currentModel: 'another' });
      expect(
        document.querySelector('[data-web-shell-expanded-editor]'),
      ).not.toBeNull();
      const expanded = document.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-expanded-editor] textarea',
      )!;
      expect(expanded.getAttribute('aria-label')).toBe('Ask anything');
      expect(expanded.placeholder).toBe('Ask anything');
      expect(expanded.getAttribute('autocapitalize')).toBe('off');
      expect(expanded.getAttribute('autocorrect')).toBe('off');
      expect(expanded.getAttribute('spellcheck')).toBe('false');
      await act(async () => {
        rerenderChatEditor(container, { ...props, ...change });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(
        document.querySelector('[data-web-shell-expanded-editor]'),
      ).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      if ('disabled' in change)
        expect(document.activeElement).not.toBe(backend.textareaRef.current);
    },
  );

  // 展開編集が無効になっても、次に開いたダイアログからフォーカスを奪わないこと。
  it('does not steal focus from the next dialog when expanded editing becomes disabled', async () => {
    mobileComposer('draft');
    const container = renderChatEditor({});
    await clickButton('Expand editor');
    const approval = document.createElement('button');
    document.body.append(approval);
    try {
      await act(async () => rerenderChatEditor(container, { disabled: true }));
      approval.focus();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(document.activeElement).toBe(approval);
    } finally {
      approval.remove();
    }
  });

  // セッションが変わっても「キーボードを隠す」ボタンをフォーカス状態と同期させ、クリックはバブリング（親へ伝播）させること。
  it('keeps Hide keyboard in sync with focus across session changes and allows clicks to bubble', async () => {
    const backend = mobileComposer('draft');
    const container = renderChatEditor({ sessionId: 'a' });
    act(() => backend.textareaRef.current!.focus());
    rerenderChatEditor(container, { sessionId: 'b' });
    expect(
      document.querySelector('[aria-label="Hide keyboard"]'),
    ).not.toBeNull();
    const onClick = vi.fn();
    document.addEventListener('click', onClick);
    try {
      await clickButton('Hide keyboard');
      expect(onClick).toHaveBeenCalledOnce();
      expect(document.activeElement).not.toBe(backend.textareaRef.current);
    } finally {
      document.removeEventListener('click', onClick);
    }
  });

  // 【補足】履歴検索パネルに設定された CSS 変数（使える高さ room とずらし量 shift）を読み出す補助関数。
  function historyPanelFit(container: HTMLElement) {
    const panel = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-history-search]',
    )!.parentElement!.parentElement!;
    return {
      room: panel.style.getPropertyValue('--chat-editor-search-room'),
      shift: panel.style.getPropertyValue('--chat-editor-search-shift'),
    };
  }

  // Only the composer surface and hidden-overflow ancestors get a real top, so
  // measuring any other node changes the result.
  //
  // 日本語
  // コンポーザー面と overflow が hidden の祖先要素だけに実際の top 座標を与える。それ以外の要素を測ると結果が変わってしまう。
  // 【補足】getBoundingClientRect をスパイし、レイアウト計算をしない jsdom に疑似的な座標を返させる。
  function mockComposerGeometry(geometry: {
    composerTop: number;
    clipTop: number;
  }) {
    return vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { top: geometry.composerTop } as DOMRect;
        }
        return {
          top: this.style.overflowY === 'hidden' ? geometry.clipTop : -1000,
        } as DOMRect;
      });
  }

  type CapturedResizeObserver = {
    callback: ResizeObserverCallback;
    targets: Set<Element>;
  };

  // The harness ResizeObserver stub never fires, so re-measure paths wired
  // through observe() are only reachable when the test invokes the callback.
  //
  // 日本語
  // テスト環境の ResizeObserver スタブは一度も発火しないので、observe() 経由でつながった再計測処理には、
  // テストがコールバックを直接呼んだときにしか到達できない。
  // 【補足】captureResizeObservers() で ResizeObserver を一時的に差し替えて監視対象を記録し、fireResize() で手動発火する。
  // 使い終わったら restore() で元に戻す。
  function captureResizeObservers(): {
    observers: CapturedResizeObserver[];
    restore: () => void;
  } {
    const observers: CapturedResizeObserver[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private readonly captured: CapturedResizeObserver;
      constructor(callback: ResizeObserverCallback) {
        this.captured = { callback, targets: new Set() };
        observers.push(this.captured);
      }
      observe(target: Element) {
        this.captured.targets.add(target);
      }
      unobserve(target: Element) {
        this.captured.targets.delete(target);
      }
      disconnect() {
        this.captured.targets.clear();
      }
    } as typeof ResizeObserver;
    return {
      observers,
      restore: () => {
        globalThis.ResizeObserver = original;
      },
    };
  }

  function fireResize(
    observers: readonly CapturedResizeObserver[],
    target: Element,
  ): void {
    for (const observer of observers) {
      if (observer.targets.has(target)) {
        observer.callback([], {} as ResizeObserver);
      }
    }
  }

  // 履歴パネルの高さを、コンポーザーより上の余白に収めること。
  it('limits the history panel to the room above the composer', () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const rect = mockComposerGeometry({ composerTop: 182, clipTop: 0 });
    try {
      const container = renderChatEditor({});
      expect(historyPanelFit(container)).toEqual({
        room: '174px',
        shift: '0px',
      });
    } finally {
      rect.mockRestore();
    }
  });

  // 履歴パネルを再計測し、クリッピング（はみ出しを切り取る）祖先要素より下に保つこと。
  it('re-measures the history panel and keeps it below a clipping ancestor', async () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const geometry = { composerTop: 182, clipTop: 0 };
    const rect = mockComposerGeometry(geometry);
    const settle = (dispatch: () => void) =>
      act(async () => {
        dispatch();
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
    try {
      const container = renderChatEditor({});
      expect(historyPanelFit(container).room).toBe('174px');

      // A header above the clipping pane leaves less than the minimum height,
      // so the panel moves down over the composer instead of under the header.
      //
      // 日本語
      // クリッピングする領域の上にヘッダーがあると最低高さ未満の余白しか残らないので、パネルはヘッダーの下に潜らず、
      // コンポーザーの上に重なる位置まで下へずれる。
      container.style.overflowY = 'hidden';
      geometry.clipTop = 120;
      await settle(() => window.dispatchEvent(new Event('resize')));
      expect(historyPanelFit(container)).toEqual({
        room: '96px',
        shift: '42px',
      });

      geometry.composerTop = 300;
      await settle(() => container.dispatchEvent(new Event('scroll')));
      expect(historyPanelFit(container)).toEqual({
        room: '172px',
        shift: '0px',
      });
    } finally {
      rect.mockRestore();
    }
  });

  // コンポーザー自体のサイズが変わったら、履歴パネルを再計測すること。
  it('re-measures the history panel when the composer itself resizes', async () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const geometry = { composerTop: 182, clipTop: 0 };
    const rect = mockComposerGeometry(geometry);
    const { observers, restore } = captureResizeObservers();
    try {
      const container = renderChatEditor({});
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      expect(historyPanelFit(container)).toEqual({
        room: '174px',
        shift: '0px',
      });

      // The composer grows (a multi-line draft, a new attachment); the panel
      // re-fits through the ResizeObserver on the container.
      //
      // 日本語
      // コンポーザーが大きくなる（複数行の下書き、新しい添付）と、コンテナの ResizeObserver を通じてパネルが再調整される。
      geometry.composerTop = 300;
      await act(async () => {
        fireResize(observers, surface);
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
      expect(historyPanelFit(container)).toEqual({
        room: '292px',
        shift: '0px',
      });
    } finally {
      rect.mockRestore();
      restore();
    }
  });

  // 履歴パネルを最小高さではなく、実際に描画された高さに合わせること。
  it('fits the history panel to its rendered height, not its minimum', async () => {
    mobileComposer('draft');
    composerCoreState.searchMode = true;
    const rect = mockComposerGeometry({ composerTop: 182, clipTop: 120 });
    const { observers, restore } = captureResizeObservers();
    const height = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.className.includes('searchPanel') ? 70 : 0;
      });
    try {
      const container = renderChatEditor({});
      expect(historyPanelFit(container)).toEqual({
        room: '174px',
        shift: '0px',
      });

      // With no matches the panel is just the search bar (70px), so once the
      // room drops to 54px the panel overlaps the composer by its own 16px
      // overflow rather than the 42px the 96px minimum would charge. The
      // re-measure arrives through the ResizeObserver on the panel, which a
      // change in match count resizes without touching the container.
      //
      // 日本語
      // 一致が無いとパネルは検索バーだけ（70px）になるので、余白が 54px まで減ったとき、パネルがコンポーザーに重なる量は
      // 96px の最小高さで計算した 42px ではなく、パネル自身のはみ出し分 16px になる。再計測はパネルの ResizeObserver
      // から届く。一致件数が変わるとコンテナには触れずにパネルの大きさだけが変わるため。
      const panel = container.querySelector<HTMLElement>(
        '[class*="searchPanel"]',
      )!;
      container.style.overflowY = 'hidden';
      await act(async () => {
        fireResize(observers, panel);
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
      expect(historyPanelFit(container)).toEqual({
        room: '70px',
        shift: '16px',
      });
    } finally {
      height.mockRestore();
      rect.mockRestore();
      restore();
    }
  });

  // 計測したワークスペース行の高さを、コンポーザーの高さ上限に加えること。
  it('adds the measured workspace row height to the composer cap', () => {
    mobileComposer('draft');
    const { observers, restore } = captureResizeObservers();
    const height = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.className.includes('mobileContextRow') ? 92 : 0;
      });
    try {
      // The branch usually arrives after the composer mounts.
      // ブランチ情報は通常、コンポーザーのマウント後に届く。
      const container = renderChatEditor({});
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      expect(
        surface.style.getPropertyValue('--chat-editor-context-row-height'),
      ).toBe('');
      rerenderChatEditor(container, { gitBranch: 'main' });
      expect(
        surface.style.getPropertyValue('--chat-editor-context-row-height'),
      ).toBe('92px');

      // A long branch can wrap an already-mounted row; only the
      // ResizeObserver refreshes the allowance then.
      //
      // 日本語
      // 長いブランチ名はマウント済みの行を折り返させることがあり、そのとき余白を更新するのは ResizeObserver だけ。
      const row = surface.querySelector<HTMLElement>(
        '[class*="mobileContextRow"]',
      )!;
      height.mockImplementation(function (this: HTMLElement) {
        return this.className.includes('mobileContextRow') ? 136 : 0;
      });
      act(() => fireResize(observers, row));
      expect(
        surface.style.getPropertyValue('--chat-editor-context-row-height'),
      ).toBe('136px');
    } finally {
      height.mockRestore();
      restore();
    }
  });

  // ドロワーの Live 項目を、ブラウザ対応とホストの音声オプトインで出し分け、制御されたダイアログを開くこと。
  it('gates the drawer Live entry by support and host voice opt-in and opens the controlled dialog', async () => {
    mobileComposer();
    const props: ChatEditorRenderProps = {
      visibleToolbarActions: ['addMenu', 'voice'],
    };
    const container = renderChatEditor(props);
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]')!.textContent,
    ).not.toContain('Open Live Voice');
    await clickButton('close');
    liveVoiceState.supported = true;
    rerenderChatEditor(container, props);
    await clickButton('Add to message');
    await clickButton('Open Live Voice');
    expect(
      container
        .querySelector('[data-testid="live-voice-button"]')!
        .getAttribute('data-open'),
    ).toBe('true');
    rerenderChatEditor(container, { visibleToolbarActions: ['addMenu'] });
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]')!.textContent,
    ).not.toContain('Open Live Voice');
    await clickButton('close');
    rerenderChatEditor(container, {
      visibleToolbarActions: ['addMenu', 'voice'],
      composerIntegrations: undefined,
    });
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
    await clickButton('Add to message');
    expect(
      document.querySelector('[data-web-shell-mobile-add-menu]')!.textContent,
    ).not.toContain('Open Live Voice');
  });

  // 下書きがあっても停止と送信に届き、下書きを消さないこと。
  it('keeps stop and send reachable with a draft without clearing it', async () => {
    const backend = mobileComposer('keep this draft');
    composerCoreState.hasContent = true;
    const onCancel = vi.fn();
    const container = renderChatEditor({ isRunning: true, onCancel });
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-stop]',
    )!;
    expect(stop.disabled).toBe(false);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!.disabled,
    ).toBe(false);
    act(() => stop.click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(backend.textareaRef.current!.value).toBe('keep this draft');
    expect(composerCoreState.setText).not.toHaveBeenCalled();
  });

  // textarea を blur させ、それがコンポーザーへのフォーカスとして跳ね返らないこと。
  it('blurs the textarea without bubbling back into composer focus', async () => {
    const backend = mobileComposer('draft');
    renderChatEditor({});
    act(() => backend.textareaRef.current!.focus());
    composerCoreState.focus.mockClear();
    await clickButton('Hide keyboard');
    expect(document.activeElement).not.toBe(backend.textareaRef.current);
    expect(composerCoreState.focus).not.toHaveBeenCalled();
    expect(backend.textareaRef.current!.value).toBe('draft');
  });

  // 同じ下書きを展開し、添付を落とさずに選択範囲を復元すること。
  it('expands the same draft and restores selection without dropping attachments', async () => {
    const backend = mobileComposer('hello world');
    const container = renderChatEditor({
      pastedFiles: [
        { name: 'notes.txt', media_type: 'text/plain', text: 'notes' },
      ],
    });
    backend.textareaRef.current!.setSelectionRange(2, 5);
    await clickButton('Expand editor');
    const expanded = document.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-expanded-editor] textarea',
    )!;
    expect(expanded.value).toBe('hello world');
    expect([expanded.selectionStart, expanded.selectionEnd]).toEqual([2, 5]);
    act(() => {
      expanded.setSelectionRange(6, 6);
      expanded.focus();
      expanded.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      expanded.blur();
    });
    await clickButton('Done');
    expect(backend.textareaRef.current!.value).toBe('hello world');
    expect([
      backend.textareaRef.current!.selectionStart,
      backend.textareaRef.current!.selectionEnd,
    ]).toEqual([6, 6]);
    expect(
      container.querySelector('[data-web-shell-composer-attachments]')!
        .textContent,
    ).toContain('notes');
    expect(mockComposerCoreState.pastedFiles).toHaveLength(1);
  });

  // 持ち主のセッションが変わったら展開編集を閉じること。
  it('closes expanded editing when the owning session changes', async () => {
    mobileComposer('draft');
    const container = renderChatEditor({ sessionId: 'a' });
    await clickButton('Expand editor');
    rerenderChatEditor(container, { sessionId: 'b' });
    expect(
      document.querySelector('[data-web-shell-expanded-editor]'),
    ).toBeNull();
  });

  // ターンをキャンセルせずに、シェルモードを明示的に抜けられること。
  it('offers explicit shell exit without canceling a turn', async () => {
    mobileComposer();
    composerCoreState.shellMode = true;
    const onCancel = vi.fn();
    renderChatEditor({ isRunning: true, onCancel });
    await clickButton('Exit Shell');
    expect(composerCoreState.toggleShellMode).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  // モバイルの音声入力中は、縮小したツールバーを維持すること。
  it('retains the reduced toolbar during mobile voice capture', () => {
    mobileComposer();
    const container = renderChatEditor({
      currentModel: 'qwen-test',
      availableModels: [{ id: 'qwen-test' }],
    });
    act(() => voiceButtonState.onActiveChange?.(true));
    expect(
      container.querySelector('[data-mobile-voice-active="true"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-composer-submit]'),
    ).not.toBeNull();
    act(() => voiceButtonState.onActiveChange?.(false));
    expect(
      container.querySelector('[data-mobile-voice-active="true"]'),
    ).toBeNull();
  });

  // モバイルのコンテキスト表示位置を、広い（iPad）・中間（分割表示）・狭い（スマホ 3A）幅で切り替えること。
  it('switches mobile context placement across wide (iPad), medium (split), and narrow (phone 3A) widths', () => {
    const backend = mobileComposer('draft');
    const { observers, restore } = captureResizeObservers();
    let containerWidth = 768;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: containerWidth } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    const workspaces = [
      {
        id: 'w1',
        label: 'primary',
        cwd: '/tmp/primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'w2',
        label: 'secondary',
        cwd: '/tmp/secondary',
        primary: false,
        trusted: true,
      },
    ];
    try {
      const container = renderChatEditor({
        workspaces,
        selectedWorkspaceCwd: '/tmp/secondary',
        onSelectWorkspace: vi.fn(),
        gitBranch: 'feature/mobile-bar',
        contextChipPlacement: 'below',
      });
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      const actions = () =>
        container.querySelector<HTMLElement>(
          '[data-web-shell-mobile-editing-actions]',
        )!;

      // Wide (iPad): inline workspace + full git branch alongside the 7 keys.
      // 広い（iPad）: 7 つの編集キーと並んで、インラインのワークスペース + ブランチ名のフル表示。
      expect(actions().getAttribute('data-mobile-layout')).toBe('wide');
      expect(
        actions().querySelector('[class*="mobileContextRow"]'),
      ).not.toBeNull();
      expect(
        actions().querySelector('[aria-label="Workspace"]')?.textContent,
      ).toContain('secondary');
      expect(
        actions().querySelector('[data-web-shell-git-branch]')?.className,
      ).not.toContain('gitBranchChipCompact');
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();

      // Medium (iPad narrow split): inline workspace + compact git branch.
      // 中間（iPad の狭い分割）: インラインのワークスペース + 短縮表示のブランチ名。
      containerWidth = 480;
      act(() => fireResize(observers, surface));
      expect(actions().getAttribute('data-mobile-layout')).toBe('medium');
      expect(
        actions().querySelector('[class*="mobileContextRow"]'),
      ).not.toBeNull();
      expect(
        actions().querySelector('[aria-label="Workspace"]')?.textContent,
      ).toContain('secondary');
      expect(
        actions().querySelector('[data-web-shell-git-branch]')?.className,
      ).toContain('gitBranchChipCompact');
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();

      // Narrow (phone 3A): top row has only the 7 editing keys; workspace + git
      // move below the composer while blurred and hide while focused.
      //
      // 日本語
      // 狭い（スマホ 3A）: 上の行には 7 つの編集キーだけ。ワークスペースと Git はフォーカスが無いときはコンポーザーの下へ移り、
      // フォーカス中は隠れる。
      containerWidth = 390;
      act(() => fireResize(observers, surface));
      expect(actions().getAttribute('data-mobile-layout')).toBe('narrow');
      expect(actions().querySelector('[class*="mobileContextRow"]')).toBeNull();
      const belowRow = container.querySelector(
        '[data-web-shell-composer-context-row]',
      )!;
      expect(belowRow).not.toBeNull();
      expect(
        belowRow.querySelector('[aria-label="Workspace"]')?.textContent,
      ).toContain('secondary');
      expect(
        belowRow.querySelector('[data-web-shell-git-branch]')?.textContent,
      ).toContain('feature/mobile-bar');

      act(() => backend.textareaRef.current!.focus());
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();

      act(() => backend.textareaRef.current!.blur());
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).not.toBeNull();

      // Narrow + existing session (`header`): workspace is owned by the header
      // and is not duplicated under the composer.
      //
      // 日本語
      // 狭い + 既存セッション（`header`）: ワークスペースはヘッダーが持つので、コンポーザーの下に重複表示しない。
      rerenderChatEditor(container, {
        workspaces,
        selectedWorkspaceCwd: '/tmp/secondary',
        onSelectWorkspace: vi.fn(),
        gitBranch: 'feature/mobile-bar',
        contextChipPlacement: 'header',
      });
      const headerBelowRow = container.querySelector(
        '[data-web-shell-composer-context-row]',
      )!;
      expect(headerBelowRow).not.toBeNull();
      expect(
        headerBelowRow.querySelector('[aria-label="Workspace"]'),
      ).toBeNull();
      expect(
        headerBelowRow.querySelector('[data-web-shell-git-branch]'),
      ).not.toBeNull();
      for (const width of [480, 560]) {
        containerWidth = width;
        act(() => fireResize(observers, surface));
        expect(actions().querySelector('[aria-label="Workspace"]')).toBeNull();
        expect(
          actions().querySelector('[data-web-shell-git-branch]'),
        ).not.toBeNull();
      }

      // Without git either, existing sessions render zero rows below.
      // Git も無ければ、既存セッションではコンポーザーの下に行を 1 つも描画しない。
      rerenderChatEditor(container, {
        workspaces,
        selectedWorkspaceCwd: '/tmp/secondary',
        onSelectWorkspace: vi.fn(),
        contextChipPlacement: 'header',
      });
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();
      for (const [width, tier] of [
        [419, 'narrow'],
        [420, 'medium'],
        [559, 'medium'],
        [560, 'wide'],
      ] as const) {
        containerWidth = width;
        act(() => fireResize(observers, surface));
        expect(actions().getAttribute('data-mobile-layout')).toBe(tier);
        if (tier !== 'narrow') {
          expect(
            actions().querySelector('[class*="mobileContextRow"]'),
          ).toBeNull();
        }
        expect(container.querySelector('[aria-label="Workspace"]')).toBeNull();
      }
    } finally {
      rectSpy.mockRestore();
      restore();
    }
  });

  // 応答的（responsive）なコンテキスト配置を通じて、読み取り専用のワークスペース表示を保つこと。
  it('preserves the read-only workspace indicator through responsive context placement', () => {
    const backend = mobileComposer('draft');
    const { observers, restore } = captureResizeObservers();
    let containerWidth = 768;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: containerWidth } as DOMRect;
        }
        return { width: 0 } as DOMRect;
      });
    const props = {
      workspaceName: 'api',
      workspaceTitle: 'api',
      workspaceFeaturesEnabled: true,
      visibleToolbarActions: ['workspace'] as const,
      contextChipPlacement: 'below' as const,
    };
    try {
      const container = renderChatEditor(props);
      const surface = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      )!;
      const actions = () =>
        container.querySelector('[data-web-shell-mobile-editing-actions]')!;
      for (const width of [768, 480]) {
        containerWidth = width;
        act(() => fireResize(observers, surface));
        const selector = actions().querySelector('[data-web-shell-workspace]')!;
        expect(selector).not.toBeNull();
        expect(selector.getAttribute('data-web-shell-workspace-title')).toBe(
          'api',
        );
      }
      containerWidth = 390;
      act(() => fireResize(observers, surface));
      const below = () =>
        container.querySelector('[data-web-shell-composer-context-row]')!;
      expect(actions().querySelector('[class*="mobileContextRow"]')).toBeNull();
      expect(
        below().querySelector('[data-web-shell-workspace]'),
      ).not.toBeNull();
      act(() => backend.textareaRef.current!.focus());
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();
      act(() => backend.textareaRef.current!.blur());
      expect(below()).not.toBeNull();

      rerenderChatEditor(container, {
        ...props,
        contextChipPlacement: 'header',
      });
      containerWidth = 390;
      act(() => fireResize(observers, surface));
      expect(
        container.querySelector('[data-web-shell-composer-context-row]'),
      ).toBeNull();
    } finally {
      rectSpy.mockRestore();
      restore();
    }
  });

  // Git の機能が消えたら古い Git メニューの所有記録を消し、機能が戻ったら復帰すること。
  it('clears stale Git menu ownership when Git capability disappears and recovers', () => {
    mobileComposer('draft');
    const onGitModeIntentChange = vi.fn();
    const withGit = {
      gitBranch: 'feature/mobile-bar',
      gitModeIntent: { mode: 'current' as const },
      onGitModeIntentChange,
      visibleToolbarActions: ['gitBranch'] as const,
      contextChipPlacement: 'below' as const,
    };
    const container = renderChatEditor(withGit);
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    expect(chip).not.toBeNull();

    act(() => chip.click());
    expect(
      document.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();

    // Simulate a failed Git poll removing gitBranch and gitModeIntent.
    // Git 状態のポーリング失敗で gitBranch と gitModeIntent が消えた状態を再現する。
    rerenderChatEditor(container, {
      visibleToolbarActions: ['gitBranch'] as const,
      contextChipPlacement: 'below' as const,
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    // Restoring the same Git props must keep the popover closed until tapped again.
    // 同じ Git の props を戻しても、再びタップされるまでポップオーバーは閉じたままでなければならない。
    rerenderChatEditor(container, withGit);
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    const restoredChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    act(() => restoredChip.click());
    expect(
      document.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
  });

  // 【補足】フォローアップ提案（AI が次に送りそうな入力を候補として示す機能）が表示中の状態をモックに設定する補助関数。
  function visibleFollowup() {
    composerCoreState.followupState = {
      isVisible: true,
      suggestion: 'run the tests',
    };
  }

  // タッチ端末では、フォローアップのチップバーを唯一の「受け入れ」操作面として表示すること。
  it('shows the follow-up chip bar as the only touch accept surface', () => {
    mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-followup-accept]')
        ?.textContent,
    ).toBe('run the tests');
    const editingRow = container.querySelector(
      '[data-web-shell-mobile-editing-actions]',
    )!;
    expect(editingRow).not.toBeNull();
    expect(
      editingRow.querySelector('[data-web-shell-mobile-followup-accept]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-followup-fill]'),
    ).toBeNull();
    const accept = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-followup-accept]',
    )!;
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    accept.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Accept suggestion');
  });

  // 編集キー行の方向キーとスラッシュキーを、コンポーザーのコアにつなぐこと。
  it('wires the editing-row direction and slash keys to the composer core', async () => {
    mobileComposer('draft');
    const container = renderChatEditor({ visibleToolbarActions: [] });
    for (const [hook, key] of [
      ['[data-web-shell-mobile-caret-up]', 'up'],
      ['[data-web-shell-mobile-caret-down]', 'down'],
      ['[data-web-shell-mobile-caret-right]', 'right'],
      ['[data-web-shell-mobile-insert-slash]', 'slash'],
    ] as const) {
      const button = container.querySelector<HTMLButtonElement>(hook)!;
      expect(button).not.toBeNull();
      await act(async () => {
        button.click();
      });
      expect(composerCoreState.pressEditingKey).toHaveBeenCalledWith(key);
    }
    expect(composerCoreState.pressEditingKey).toHaveBeenCalledTimes(4);
  });

  // 補完候補が一致するときに限り、右キーで受け入れられることを（読み上げ等で）案内すること。
  it('announces the accept on the right key exactly when a completion matches', () => {
    mobileComposer('run');
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Accept suggestion');
    mobileComposer('other');
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Move cursor right');
    mobileComposer('run the tests');
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(
      container
        .querySelector('[data-web-shell-mobile-caret-right]')
        ?.getAttribute('aria-label'),
    ).toBe('Move cursor right');
  });

  // 簡易版には編集キー行を出さないこと。
  it('keeps the editing-row keys out of the simple variant', () => {
    mobileComposer();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
    });
    expect(
      container.querySelector('[data-web-shell-mobile-caret-up]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-insert-slash]'),
    ).toBeNull();
  });

  // フォローアップを送信せずに下書きへ受け入れること。
  it('accepts the follow-up into the draft without submitting', async () => {
    mobileComposer();
    visibleFollowup();
    renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('run the tests');
    expect(composerCoreState.onAcceptFollowup).toHaveBeenCalledWith('tab');
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  // フォローアップ提案を受け入れずに閉じること。
  it('dismisses the follow-up suggestion without accepting it', async () => {
    mobileComposer();
    visibleFollowup();
    renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('Dismiss suggestion');
    expect(composerCoreState.onDismissFollowup).toHaveBeenCalledOnce();
    expect(composerCoreState.onAcceptFollowup).not.toHaveBeenCalled();
  });

  // 空の textarea にフォーカスせずに閉じること（キーボードを勝手に出さない）。
  it('dismisses without focusing the empty textarea', async () => {
    mobileComposer();
    visibleFollowup();
    renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('Dismiss suggestion');
    expect(composerCoreState.focus).not.toHaveBeenCalled();
  });

  // タッチ用 textarea で、IME 変換（composition）とキャレット列のリセットをつなぐこと。
  it('wires IME composition and caret-column resets on the touch textarea', () => {
    const backend = mobileComposer();
    renderChatEditor({ visibleToolbarActions: [] });
    const textarea = backend.textareaRef.current!;
    act(() => {
      textarea.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
    });
    expect(composerCoreState.setComposing).toHaveBeenLastCalledWith(true);
    act(() => {
      textarea.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true }),
      );
    });
    expect(composerCoreState.setComposing).toHaveBeenLastCalledWith(false);
    // React synthesizes onSelect from selectionchange/keyup, not from a
    // native select event, and suppresses it while a mousedown is open —
    // sibling tests dispatch unpaired mousedowns, so close one first.
    //
    // 日本語
    // React は onSelect を、ネイティブの select イベントではなく selectionchange / keyup から合成し、mousedown が
    // 押されたままの間はそれを抑止する。兄弟テストが対になっていない mousedown を送っているので、先に 1 つ閉じておく。
    act(() => {
      textarea.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      textarea.focus();
      textarea.setSelectionRange(1, 2);
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(composerCoreState.resetVerticalColumn).toHaveBeenCalled();
  });

  // 下書きが空の間は、展開した textarea でも提案を表示し続けること。
  it('keeps the suggestion on the expanded textarea while the draft is empty', async () => {
    const backend = mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    await clickButton('Expand editor');
    const expanded = document.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-expanded-editor] textarea',
    )!;
    expect(expanded.placeholder).toBe('run the tests');
    expect(expanded.getAttribute('aria-label')).toBe('run the tests');
    backend.value = 'draft';
    rerenderChatEditor(container, { visibleToolbarActions: [] });
    expect(expanded.placeholder).toBe('Ask anything');
    expect(expanded.getAttribute('aria-label')).toBe('Ask anything');
  });

  // 下書きに文字が入ったら、フォローアップの操作を隠すこと。
  it('hides the follow-up controls once the draft has text', () => {
    mobileComposer('draft');
    visibleFollowup();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  // 提案が表示対象でないときは、フォローアップの操作を隠すこと。
  it('hides the follow-up controls when no suggestion is visible', () => {
    mobileComposer();
    const container = renderChatEditor({ visibleToolbarActions: [] });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  // デスクトップのバックエンドではフォローアップの操作を出さないこと。
  it('keeps the follow-up controls off the desktop backend', () => {
    visibleFollowup();
    const container = renderChatEditor({});
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  // コンポーザーが無効な間は、フォローアップの操作を隠すこと。
  it('hides the follow-up controls while the composer is disabled', () => {
    mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({
      disabled: true,
      visibleToolbarActions: [],
    });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).toBeNull();
  });

  // 簡易版でもフォローアップのチップバーを表示すること。
  it('shows the follow-up chip bar in the simple variant', () => {
    mobileComposer();
    visibleFollowup();
    const container = renderChatEditor({
      customization: { composerVariant: 'simple' },
    });
    expect(
      container.querySelector('[data-web-shell-mobile-followup]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-mobile-editing-actions]'),
    ).toBeNull();
  });
});

// 【補足】@ メンション（"@" で始めるファイル等の参照）の候補提供元（provider）を、ChatEditor の props で
// 渡さなかったときにカスタマイズ設定（WebShellCustomization）から補うこと、および props が優先されることの検証。
describe('ChatEditor at mention context fallback', () => {
  const tablesProvider = {
    id: 'tables',
    label: 'Tables',
    async search() {
      return [];
    },
  };
  const hostFilesProvider = {
    id: 'files-host',
    label: 'Host files',
    async search() {
      return [];
    },
  };

  // ChatEditor の props で省略されたら、カスタマイズの atProviders を使うこと。
  it('uses customization atProviders when ChatEditor props omit them', () => {
    const contextProviders = [tablesProvider];
    renderChatEditor({
      customization: { atProviders: contextProviders },
    });
    expect(latestComposerCoreOptions.current?.atProviders).toBe(
      contextProviders,
    );
  });

  // カスタマイズより、明示的な atProviders props を優先すること。
  it('prefers explicit atProviders props over customization', () => {
    const contextProviders = [tablesProvider];
    const propProviders = [hostFilesProvider];
    renderChatEditor({
      customization: { atProviders: contextProviders },
      atProviders: propProviders,
    });
    expect(latestComposerCoreOptions.current?.atProviders).toBe(propProviders);
  });

  // ChatEditor の props で省略されたら、カスタマイズの builtinAtProviders を使うこと。
  it('uses customization builtinAtProviders when ChatEditor props omit them', () => {
    const builtinAtProviders = { exclude: ['extensions'] as const };
    renderChatEditor({
      customization: { builtinAtProviders },
    });
    expect(latestComposerCoreOptions.current?.builtinAtProviders).toBe(
      builtinAtProviders,
    );
  });

  // カスタマイズより、明示的な builtinAtProviders props を優先すること。
  it('prefers explicit builtinAtProviders props over customization', () => {
    renderChatEditor({
      customization: { builtinAtProviders: { exclude: ['extensions'] } },
      builtinAtProviders: { exclude: ['files'] },
    });
    expect(latestComposerCoreOptions.current?.builtinAtProviders).toEqual({
      exclude: ['files'],
    });
  });
});

// 【補足】ファイルのワークスペースへのアップロード可否（gating）と、ドラッグ&ドロップの振り分けの検証。
// アップロードが有効になるのは「daemon が 'workspace_file_upload' 機能を提供し、ワークスペースが信頼済み」の場合だけ。
// ドロップされたファイルは次のいずれかの経路（lane）に振り分けられる:
//   1. 添付（attach / reference）: コンポーザーの添付として取り込む（ingestFiles）
//   2. アップロード（upload）: daemon 経由でワークスペースへ保存し、@参照タグを挿入する
//   3. 両方使えるときは、どちらにするかを選ぶダイアログを出す
// また、アップロード中の送信ガード、セッション切り替え時のキャンセル、古い対象への誤アップロード防止も確認する。
// makeWorkspace() はテスト用のワークスペース状態、dispatchDrag() は疑似ドラッグイベント送信、
// chooseDropAction() は選択ダイアログのボタン押下を行う補助関数。
describe('ChatEditor file upload gating', () => {
  const makeWorkspace = (
    features: string[],
    trusted = true,
    maxUploadBytes = 50 * 1024 * 1024,
  ) => ({
    client: { uploadWorkspaceFile: vi.fn() },
    capabilities: {
      features,
      limits: { maxWorkspaceFileUploadBytes: maxUploadBytes },
      workspaces: [{ cwd: '/workspace', primary: true, trusted }],
    },
  });

  const dispatchDrag = (
    target: Element,
    type: string,
    types: string[],
    files: File[] = [],
    items?: Array<{ file: File; isDirectory?: boolean }>,
  ) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    // When `items` is provided it mimics the DataTransfer items API (how
    // browsers expose dropped folders); without it the handler falls back to
    // `dataTransfer.files`.
    //
    // 日本語
    // `items` を渡すと DataTransfer の items API（ブラウザがドロップされたフォルダを表現する方法）を模倣する。
    // 渡さなければ、ハンドラは `dataTransfer.files` にフォールバックする。
    const transferItems = items?.map(({ file, isDirectory }) => ({
      kind: 'file',
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ isDirectory: isDirectory === true }),
    }));
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        types,
        files,
        ...(transferItems ? { items: transferItems } : {}),
      },
    });
    act(() => target.dispatchEvent(event));
    return event;
  };

  const chooseDropAction = (action: 'cancel' | 'reference' | 'upload') => {
    const button = document.querySelector<HTMLButtonElement>(
      `[data-web-shell-drop-choice-dialog] [data-drop-action="${action}"]`,
    );
    expect(button).not.toBeNull();
    act(() => button?.click());
  };

  afterEach(() => {
    uploadWorkspaceState.current = undefined;
  });

  // 機能（capability）があればアップロードの入口を有効にすること。
  it('enables the upload entry point when the capability is present', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    expect(
      container.querySelector('[data-web-shell-upload-input]'),
    ).not.toBeNull();
  });

  // daemon の機能を有効にせずとも、明示的な Managed のアップロード先を通じてアップロードすること。
  it('uploads through an explicit Managed target without enabling daemon features', async () => {
    const metadata = { managedUpload: { source: 'managed-workspace' } };
    const client = {
      uploadWorkspaceFile: vi.fn(async () => ({
        kind: 'file_upload' as const,
        path: 'a.pdf',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}` as const,
      })),
    };
    const target = {
      client,
      targetKey: 'managed-workspace',
      maxBytes: 8 * 1024 * 1024,
      createReference: (path: string): WebShellComposerTag => ({
        id: `file:${path}`,
        kind: 'file',
        value: path,
        serialized: `@${path}`,
        metadata,
      }),
    };
    const container = renderChatEditor({
      workspaceFeaturesEnabled: false,
      attachmentsEnabled: false,
      fileUploadTarget: target,
    });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;
    expect(input).not.toBeNull();
    act(() => composerCoreState.onFileUploadRequest?.('.'));
    Object.defineProperty(input, 'files', {
      value: [new File(['pdf'], 'a.pdf')],
    });
    await act(async () =>
      input.dispatchEvent(new Event('change', { bubbles: true })),
    );
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [expect.objectContaining({ value: 'a.pdf', metadata })],
      { placement: 'inline', position: 'end' },
    );
    rerenderChatEditor(container, {
      workspaceFeaturesEnabled: false,
      fileUploadTarget: target,
      customization: { fileUploadEnabled: false },
    });
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
  });

  // fileUploadEnabled={false} は、機能があっても強制的に無効化すること。
  it('fileUploadEnabled={false} force-disables even with the capability', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({
      customization: { fileUploadEnabled: false },
    });
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  // fileUploadEnabled={false} でも、添付のドラッグ&ドロップは有効のままにすること。
  it('fileUploadEnabled={false} keeps attachment drag-and-drop enabled', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    renderChatEditor({ customization: { fileUploadEnabled: false } });
    expect(latestComposerCoreOptions.current?.fileDragEnabled).toBe(true);
  });

  // 添付が無効なときは、添付のドラッグ時の視覚フィードバックを無効にすること。
  it('disables attachment drag feedback when attachments are disabled', () => {
    renderChatEditor({ attachmentsEnabled: false });
    expect(latestComposerCoreOptions.current?.fileDragEnabled).toBe(false);
  });

  // 「添付のみ」のドロップ設定では、アップロードを提示しないこと。
  it('does not advertise upload for an attach-only drop preference', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({
      customization: { fileDropAction: 'attach' },
    });
    dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'dragenter',
      ['Files'],
    );
    expect(container.querySelector('[data-upload-drag-active]')).toBeNull();
  });

  // 既定ではコンポーザーのコアでファイルのドラッグ&ドロップを有効にすること。
  it('enables file drag-and-drop in the composer core by default', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    renderChatEditor({});
    expect(latestComposerCoreOptions.current?.fileDragEnabled).toBe(true);
  });

  // fileUploadEnabled={false} では、確認せずにドロップを添付へ振り分けること。
  it('fileUploadEnabled={false} routes drops to attachments without asking', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    composerCoreState.imageDropCapture.mockImplementation((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    const container = renderChatEditor({
      customization: { fileUploadEnabled: false },
    });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
    expect(container.querySelector('[data-web-shell-upload-strip]')).toBeNull();
  });

  // 既定のドロップ動作 %s・添付の有効/無効 %s の組み合わせごとに、確認ダイアログ無しで振り分けること。
  it.each([
    ['upload', true],
    ['attach', true],
    [undefined, false],
    ['attach', false],
  ] as const)(
    'routes default %s with attachments %s without asking',
    async (fileDropAction, attachmentsEnabled) => {
      const workspace = makeWorkspace(['workspace_file_upload']);
      workspace.client.uploadWorkspaceFile.mockResolvedValue({
        kind: 'file_upload',
        path: 'uploads/notes.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({
        attachmentsEnabled,
        customization: { fileDropAction, fileUploadDirectory: 'uploads' },
      });
      const files = [new File(['abc'], 'notes.txt')];
      const drop = dispatchDrag(
        container.querySelector('[data-web-shell-composer-editor]')!,
        'drop',
        ['Files'],
        files,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(drop.defaultPrevented).toBe(true);
      expect(
        document.querySelector('[data-web-shell-drop-choice-dialog]'),
      ).toBeNull();
      expect(composerCoreState.focus).toHaveBeenCalled();
      if (fileDropAction === 'attach' && attachmentsEnabled) {
        expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(files);
        expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
      } else {
        expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
        expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledWith(
          expect.objectContaining({
            path: 'uploads/notes.txt',
            data: files[0],
          }),
        );
        expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
      }
    },
  );

  // 優先したアップロードが使えないときは添付にフォールバックすること。
  it('falls back to attachments when the preferred upload is unavailable', () => {
    uploadWorkspaceState.current = makeWorkspace([]);
    const container = renderChatEditor({
      customization: { fileDropAction: 'upload' },
    });
    dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
  });

  // どちらの振り分け先も使えないときはドロップをキャンセルすること。
  it('cancels drops when neither destination is available', () => {
    const workspace = makeWorkspace([]);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({
      attachmentsEnabled: false,
      customization: { fileDropAction: 'upload' },
    });
    const onDrop = vi.fn();
    container.addEventListener('drop', onDrop);
    const drop = dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
  });

  // 振り分け条件が変わったら、保留中の選択ダイアログを閉じること: %j
  it.each([
    { attachmentsEnabled: false },
    { customization: { fileDropAction: 'attach' as const } },
  ])('closes a pending choice when routing changes: %j', (props) => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    dispatchDrag(
      container.querySelector('[data-web-shell-composer-editor]')!,
      'drop',
      ['Files'],
      [new File(['abc'], 'notes.txt')],
    );
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    rerenderChatEditor(container, props);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // ドロップしたファイルを参照（添付）にするかアップロードするかを尋ねること。
  it('asks whether dropped files should be referenced or uploaded', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const files = [new File(['png'], 'photo.png', { type: 'image/png' })];

    dispatchDrag(editor, 'drop', ['Files'], files);

    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();

    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(files);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // 選択ダイアログが開いている間は、最初のドロップを保持すること（後続のドロップで置き換えない）。
  it('keeps the first drop while its choice dialog is open', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const firstFiles = [new File(['a'], 'first.txt')];

    dispatchDrag(editor, 'drop', ['Files'], firstFiles);
    dispatchDrag(editor, 'drop', ['Files'], [new File(['b'], 'second.txt')]);
    chooseDropAction('reference');

    expect(composerCoreState.ingestFiles).toHaveBeenCalledTimes(1);
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(firstFiles);
  });

  // ドロップの選択をキャンセルしたら、取り込みもアップロードもしないこと。
  it('cancels a dropped-file choice without ingesting or uploading', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['x'], 'notes.txt')]);
    chooseDropAction('cancel');

    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // セッションの対象が変わったら、ドロップの選択ダイアログを閉じること。
  it('closes a dropped-file choice when the session target changes', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ sessionId: 'session-a' });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['x'], 'notes.txt')]);
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();

    rerenderChatEditor(container, { sessionId: 'session-b' });

    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).toBeNull();
    expect(composerCoreState.ingestFiles).not.toHaveBeenCalled();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // 任意のファイルを参照（添付）にできること。
  it('lets an arbitrary file be referenced', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'uploaded-file',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['pdf'], 'report.pdf', { type: 'application/pdf' })],
    );

    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'report.pdf' }),
    ]);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // 大きなファイルを参照にできるかどうかの判断は、添付の取り込み処理に任せること。
  it('lets the attachment ingestion path decide whether a large file can be referenced', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const files = [
      new File([new Uint8Array(512 * 1024 + 1)], 'large.txt', {
        type: 'text/plain',
      }),
    ];

    dispatchDrag(editor, 'drop', ['Files'], files);

    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-drop-action="reference"]',
      )?.disabled,
    ).toBe(false);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();

    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith(files);
  });

  // ドロップされたファイルを設定されたディレクトリへアップロードすること。
  it('uploads dropped files into the configured directory', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'uploads/notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'b'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({
      customization: { fileUploadDirectory: 'uploads' },
    });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'uploads/notes.txt',
    );
    // The directory flows through the whole chain: request path, server
    // response, and the inserted @reference.
    //
    // 日本語
    // ディレクトリは一連の流れ全体（リクエストのパス、サーバーの応答、挿入される @参照）に行き渡る。
    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          kind: 'file',
          value: 'uploads/notes.txt',
        }),
      ],
      { placement: 'inline', position: 'end' },
    );
  });

  // 既定ではドロップされたファイルをワークスペースのルートへアップロードすること。
  it('uploads dropped files to the workspace root by default', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'d'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'notes.txt',
    );
  });

  // fileUploadEnabled={true} でも機能（capability）は必須であること（上書きではなく AND 条件）。
  it('fileUploadEnabled={true} still requires the capability (AND, not override)', () => {
    // No workspace_file_upload capability: upload stays disabled even though
    // the host prop opts in — the prop does not bypass the capability check.
    //
    // 日本語
    // workspace_file_upload 機能が無い: ホストの prop がオプトインしていてもアップロードは無効のまま。prop で機能チェックを迂回することはできない。
    uploadWorkspaceState.current = makeWorkspace([]);
    const container = renderChatEditor({
      customization: { fileUploadEnabled: true },
    });
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  // 機能も prop も無ければ無効のままであること。
  it('stays disabled without the capability and without the prop', () => {
    uploadWorkspaceState.current = makeWorkspace([]);
    const container = renderChatEditor({});
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  // 未信頼のレガシー主（legacy-primary）ワークスペースでは無効のままであること。【補足】セキュリティ上の境界の確認。
  it('stays disabled for an untrusted legacy-primary workspace', () => {
    uploadWorkspaceState.current = makeWorkspace(
      ['workspace_file_upload'],
      false,
    );
    const container = renderChatEditor({});
    expect(container.querySelector('[data-web-shell-upload-input]')).toBeNull();
    expect(composerCoreState.onFileUploadRequest).toBeUndefined();
  });

  // ファイル以外のドロップ（テキスト等）は横取りしないこと。
  it('does not intercept non-file drops', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const event = dispatchDrag(surface, 'drop', ['text/plain']);
    expect(event.defaultPrevented).toBe(false);
  });

  // dragleave がデータ転送の種類（types）を含まなくても、ファイルドロップ用のオーバーレイを消すこと。
  it('clears the file-drop overlay when dragleave omits data-transfer types', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    dispatchDrag(surface, 'dragenter', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).not.toBeNull();

    dispatchDrag(surface, 'dragleave', []);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).toBeNull();
  });

  // 入れ子の dragenter の深さが完全に戻るまで、オーバーレイを残すこと。
  // 【補足】子要素に入るたびに dragenter/dragleave が発火するため、深さを数えないとオーバーレイがちらつく。
  it('keeps the overlay until nested dragenter depth fully drains', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    dispatchDrag(surface, 'dragenter', ['Files']);
    dispatchDrag(surface, 'dragenter', ['Files']);
    dispatchDrag(surface, 'dragleave', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).not.toBeNull();
    dispatchDrag(surface, 'dragleave', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).toBeNull();
  });

  // window の dragend と blur で、アップロード用のドラッグ状態を消すこと。
  it('clears the upload drag state on window dragend and blur', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    for (const type of ['dragend', 'blur']) {
      dispatchDrag(surface, 'dragenter', ['Files']);
      expect(
        container.querySelector('[data-web-shell-upload-drop-overlay]'),
      ).not.toBeNull();
      act(() => {
        window.dispatchEvent(new Event(type));
      });
      expect(
        container.querySelector('[data-web-shell-upload-drop-overlay]'),
      ).toBeNull();
    }
  });

  // アップロードのドラッグ中は、画像ドラッグ用のハイライトを抑えること。
  it('suppresses the image-drag highlight while an upload drag is active', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    composerCoreState.imageDragActive = true;
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    expect(surface.getAttribute('data-image-drag-active')).toBe('true');

    dispatchDrag(surface, 'dragenter', ['Files']);
    expect(surface.getAttribute('data-upload-drag-active')).toBe('true');
    expect(surface.hasAttribute('data-image-drag-active')).toBe(false);

    dispatchDrag(surface, 'dragleave', ['Files']);
    expect(surface.hasAttribute('data-upload-drag-active')).toBe(false);
    expect(surface.getAttribute('data-image-drag-active')).toBe('true');
  });

  // コンポーザーが無効な間は、ファイルのドラッグ&ドロップを無視すること。
  it('ignores file drag-and-drop while the composer is disabled', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ disabled: true });
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = surface.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'dragenter', ['Files']);
    expect(
      container.querySelector('[data-web-shell-upload-drop-overlay]'),
    ).toBeNull();

    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['abc'], 'report.txt')],
    );
    // Cancelled so the browser cannot navigate to the dropped file, but
    // nothing is ingested on any lane.
    //
    // 日本語
    // ブラウザがドロップされたファイルへ遷移しないよう（既定動作は）キャンセルするが、どの経路にも取り込まない。
    expect(drop.defaultPrevented).toBe(true);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
  });

  // 機能がオフのときのファイルドロップは、従来の画像経路に残すこと。
  it('keeps capability-off file drops on the legacy image lane', () => {
    const workspace = makeWorkspace([]);
    uploadWorkspaceState.current = workspace;
    composerCoreState.imageDropCapture.mockImplementation((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['x'], 'notes.txt')],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
    expect(container.querySelector('[data-web-shell-upload-strip]')).toBeNull();
  });

  // 混在したまとまりのファイルすべてを参照にできること。
  it('lets every file in a mixed batch be referenced', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [
        new File(['png'], 'photo.png', { type: 'image/png' }),
        new File(['csv'], 'data.csv', { type: 'text/csv' }),
        new File(['pdf'], 'report.pdf', { type: 'application/pdf' }),
      ],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    chooseDropAction('reference');
    expect(composerCoreState.ingestFiles).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'photo.png' }),
      expect.objectContaining({ name: 'data.csv' }),
      expect.objectContaining({ name: 'report.pdf' }),
    ]);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // ファイルドロップをエディタより先に横取りし、状態表示をエディタの上に描画すること。
  it('intercepts file drops before the editor and renders status above it', () => {
    const workspace = makeWorkspace(['workspace_file_upload'], true, 1);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const surface = container.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = surface.querySelector('[data-web-shell-composer-editor]')!;
    const editorDrop = vi.fn();
    editor.addEventListener('drop', editorDrop);
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['xx'], 'large.txt')],
    );
    chooseDropAction('upload');

    const strip = container.querySelector('[data-web-shell-upload-strip]');
    expect(drop.defaultPrevented).toBe(true);
    expect(editorDrop).not.toHaveBeenCalled();
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(composerCoreState.clearImageDragState).toHaveBeenCalledTimes(1);
    expect(strip).not.toBeNull();
    expect(strip?.nextElementSibling).toBe(surface);
    expect(surface.contains(strip)).toBe(false);
    // The daemon-advertised 1-byte cap must reach the size pre-check: the
    // 2-byte file fails locally and is never sent.
    //
    // 日本語
    // daemon が通知する 1 バイトの上限が、サイズの事前チェックまで届かなければならない。2 バイトのファイルはローカルで弾かれ、送信されない。
    expect(strip?.querySelector('[data-status="error"]')).not.toBeNull();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // アップロード状況ストリップ上でのファイルドロップをキャンセルし、タブが遷移しないようにすること。
  it('cancels file drops on the upload strip so the tab cannot navigate', () => {
    // The 1-byte cap yields a persistent error row without any HTTP call, so
    // the strip — which renders outside the drop-handling surface — exists.
    //
    // 日本語
    // 1 バイトの上限だと HTTP 呼び出し無しで消えないエラー行が出るので、ストリップ（ドロップ処理面の外側に描画される）が存在する状態になる。
    const workspace = makeWorkspace(['workspace_file_upload'], true, 1);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    dispatchDrag(editor, 'drop', ['Files'], [new File(['xx'], 'large.txt')]);
    chooseDropAction('upload');
    const strip = container.querySelector('[data-web-shell-upload-strip]')!;
    expect(strip).not.toBeNull();

    // Without the shell-level guard the browser navigates the tab to a file
    // released over the strip, tearing down the SPA mid-turn.
    //
    // 日本語
    // シェル全体のガードが無いと、ストリップの上で離したファイルへブラウザがタブを遷移させ、ターンの途中で SPA が破棄されてしまう。
    const dragOver = dispatchDrag(strip, 'dragover', ['Files']);
    expect(dragOver.defaultPrevented).toBe(true);
    const drop = dispatchDrag(
      strip,
      'drop',
      ['Files'],
      [new File(['yy'], 'other.txt')],
    );
    expect(drop.defaultPrevented).toBe(true);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // ファイル選択（picker）で選んだものを、記録しておいたディレクトリへアップロードし、タグを挿入すること。
  it('uploads picker selections into the captured directory and inserts a tag', async () => {
    const onAttachmentPreview = vi.fn();
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'docs/notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ onAttachmentPreview });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    // The @ panel's Upload item captures the browsed directory, then clicks
    // the hidden input.
    //
    // 日本語
    // @ パネルの Upload 項目は閲覧中のディレクトリを記録してから、隠しファイル入力（input type="file"）をクリックする。
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs');
    });
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    // jsdom (like browsers) rejects non-empty programmatic values on file
    // inputs, so shadow the accessor to observe the handler's reset.
    //
    // 日本語
    // jsdom は（ブラウザと同様に）ファイル入力への空でない値のプログラム代入を拒否するので、アクセサを上書きして
    // ハンドラによるリセットを観測できるようにする。
    let inputValue = 'C:\\fakepath\\notes.txt';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => inputValue,
      set: (next: string) => {
        inputValue = next;
      },
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    // Clearing the input lets re-selecting the same file fire a new change
    // event in real browsers.
    //
    // 日本語
    // 入力をクリアしておくと、実ブラウザで同じファイルを選び直したときにも新しい change イベントが発火する。
    expect(input.value).toBe('');

    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'docs/notes.txt',
    );
    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          kind: 'file',
          value: 'docs/notes.txt',
        }),
      ],
      { placement: 'inline', position: 'end' },
    );
    act(() => {
      container
        .querySelector<HTMLElement>(
          '[data-status="done"] button[class*="uploadRowPreview"]',
        )
        ?.click();
    });
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      workspacePath: 'docs/notes.txt',
    });
  });

  // アップロードのファイル選択がキャンセルされたら、削除したメンションを復元すること。
  it('restores the removed mention when the upload picker is canceled', () => {
    uploadWorkspaceState.current = makeWorkspace(['workspace_file_upload']);
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    // The @ panel passes a restore callback for the mention it deleted
    // before opening the picker; a canceled picker must invoke it exactly
    // once (one picker session, one undo).
    //
    // 日本語
    // @ パネルは、ファイル選択を開く前に削除したメンションを戻すための復元コールバックを渡す。キャンセルされた
    // ファイル選択はそれをちょうど 1 回呼ばなければならない（1 回の選択操作につき 1 回の取り消し）。
    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });
    act(() => {
      input.dispatchEvent(new Event('cancel'));
    });
    expect(restore).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(new Event('cancel'));
    });
    expect(restore).toHaveBeenCalledTimes(1);
  });

  // ファイル選択が変更を生んだ後は、メンションを復元しないこと。
  it('does not restore the mention once the picker produced a change', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'notes.txt',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Flush the upload this change started: without it the pending promise
    // resolves after the test body (state updates outside act, a dismiss
    // timer firing into a later test), and every sibling test flushes too.
    //
    // 日本語
    // この change が開始したアップロードを完了させる（flush）。これが無いと保留中の Promise がテスト本体の後に解決し
    // （act の外での状態更新、後のテストに発火する消去タイマー）、兄弟テストもすべて flush している。
    await act(async () => {});
    act(() => {
      input.dispatchEvent(new Event('cancel'));
    });
    expect(restore).not.toHaveBeenCalled();
  });

  // 記録した対象と一致しなくなったファイル選択の変更は無視すること。
  it('ignores picker changes whose captured target no longer matches', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    // The captured key never matches the current target when the picker was
    // not opened for it (e.g. the workspace switched while the OS picker
    // was open): the stale-target guard must block the upload.
    //
    // 日本語
    // その対象のために開かれたファイル選択でなければ、記録したキーは現在の対象と決して一致しない
    // （例: OS のファイル選択ダイアログを開いている間にワークスペースが切り替わった）。古い対象（stale target）のガードがアップロードを止めなければならない。
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    let inputValue = 'C:\\fakepath\\notes.txt';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => inputValue,
      set: (next: string) => {
        inputValue = next;
      },
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Positive control: the handler ran (it always clears the input), so
    // the negative assertion proves the stale-target guard blocked it.
    //
    // 日本語
    // 陽性対照（positive control）: ハンドラは実行された（必ず入力をクリアする）ので、否定のアサーションは
    // 古い対象のガードがアップロードを止めたことを証明している。
    expect(input.value).toBe('');
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // 画像のファイル種別から「参照したい」という意図を推測しないこと。
  it('does not infer reference intent from an image file type', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    composerCoreState.imageDropCapture.mockImplementation((event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [new File(['png'], 'photo.png', { type: 'image/png' })],
    );

    expect(drop.defaultPrevented).toBe(true);
    expect(composerCoreState.imageDropCapture).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-drop-choice-dialog]'),
    ).not.toBeNull();
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // アップロードが成功したら、インラインのファイルタグとして挿入すること。
  it('inserts a successful upload as an inline file tag', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'report (1).txt',
      sizeBytes: 3,
      hash: `sha256:${'c'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'report.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    expect(composerCoreState.addTags).toHaveBeenCalledWith(
      [
        {
          id: 'file:@report\\ \\(1\\).txt',
          kind: 'file',
          value: 'report (1).txt',
          serialized: '@report\\ \\(1\\).txt',
        },
      ],
      { placement: 'inline', position: 'end' },
    );
    // The strip must explain why the final name differs from the drop.
    // ストリップは、最終的なファイル名がドロップ時と異なる理由を説明しなければならない。
    const row = container.querySelector(
      '[data-web-shell-upload-strip] [data-status="done"]',
    );
    expect(row?.textContent).toContain('Saved as report (1).txt');
    expect(
      row?.querySelector('[title="Saved as report (1).txt"]'),
    ).not.toBeNull();
  });

  // ファイル名が変わらなかったときは、単純な「Uploaded」の文言を表示すること。
  it('shows the plain Uploaded copy when the file kept its name', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'report.txt',
      sizeBytes: 3,
      hash: `sha256:${'e'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'report.txt')]);
    chooseDropAction('upload');
    await act(async () => {});

    const row = container.querySelector(
      '[data-web-shell-upload-strip] [data-status="done"]',
    );
    expect(row?.textContent).toContain('Uploaded');
    expect(row?.textContent).not.toContain('Saved as');
  });

  // 機能はあるが上限値を通知しない daemon では、既定の 50 MiB にフォールバックすること。
  it('falls back to the 50 MiB default when a capable daemon omits the limit', async () => {
    const workspace = {
      client: { uploadWorkspaceFile: vi.fn() },
      capabilities: {
        features: ['workspace_file_upload'],
        workspaces: [{ cwd: '/workspace', primary: true, trusted: true }],
      },
    };
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'small.txt',
      sizeBytes: 2,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    const oversized = new File(['x'], 'big.bin');
    Object.defineProperty(oversized, 'size', {
      value: 50 * 1024 * 1024 + 1,
    });
    dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [oversized, new File(['ok'], 'small.txt')],
    );
    chooseDropAction('upload');
    await act(async () => {});

    const strip = container.querySelector('[data-web-shell-upload-strip]');
    expect(strip?.textContent).toContain(
      'File exceeds the 50 MiB upload limit',
    );
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'small.txt',
    );
  });

  // ドロップされたフォルダは飛ばし、存在しないファイルを公開しないこと。
  it('skips dropped folders instead of publishing phantom files', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    workspace.client.uploadWorkspaceFile.mockResolvedValue({
      kind: 'file_upload',
      path: 'data.csv',
      sizeBytes: 3,
      hash: `sha256:${'a'.repeat(64)}`,
    });
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const folder = new File([], 'myfolder');
    const file = new File(['csv'], 'data.csv', { type: 'text/csv' });
    const drop = dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [folder, file],
      [{ file: folder, isDirectory: true }, { file }],
    );
    chooseDropAction('upload');
    await act(async () => {});

    expect(drop.defaultPrevented).toBe(true);
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile.mock.calls[0][0].path).toBe(
      'data.csv',
    );
    expect(composerCoreState.addTags).toHaveBeenCalledTimes(1);
  });

  // フォルダだけのドロップは、アップロードせず画像経路に回すこと。
  it('routes folder-only drops to the image lane without uploading', () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    const folder = new File([], 'myfolder');
    dispatchDrag(
      editor,
      'drop',
      ['Files'],
      [folder],
      [{ file: folder, isDirectory: true }],
    );

    expect(composerCoreState.imageDropCapture).toHaveBeenCalledTimes(1);
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // アップロード処理中は、コンポーザーの送信を止める（gate）こと。
  it('gates the composer submit while an upload is in flight', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    let resolveUpload!: (
      value: Awaited<ReturnType<typeof workspace.client.uploadWorkspaceFile>>,
    ) => void;
    workspace.client.uploadWorkspaceFile.mockReturnValue(
      new Promise((resolve) => {
        resolveUpload = resolve;
      }),
    );
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;
    expect(composerCoreState.workspaceUploadBusy).toBe(false);

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(composerCoreState.workspaceUploadBusy).toBe(true);

    await act(async () => {
      resolveUpload({
        kind: 'file_upload',
        path: 'notes.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
    });
    expect(composerCoreState.workspaceUploadBusy).toBe(false);
  });

  // セッションが切り替わったら、処理中のアップロードをキャンセルすること。
  it('cancels an in-flight upload when the session switches', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    let signal: AbortSignal | undefined;
    workspace.client.uploadWorkspaceFile.mockImplementation((req) => {
      signal = req.signal;
      return new Promise(() => {});
    });
    uploadWorkspaceState.current = workspace;
    composerCoreState.addTags.mockClear();
    const container = renderChatEditor({ sessionId: 'session-a' });
    const editor = container.querySelector('[data-web-shell-composer-editor]')!;

    dispatchDrag(editor, 'drop', ['Files'], [new File(['abc'], 'notes.txt')]);
    chooseDropAction('upload');
    await act(async () => {});
    expect(workspace.client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-web-shell-upload-strip]'),
    ).not.toBeNull();

    // Same workspace, different session: the shared ChatEditor now shows
    // session B's draft, so session A's upload must be canceled instead of
    // appending its @file reference to session B's draft on completion.
    //
    // 日本語
    // 同じワークスペースで別のセッション: 共有の ChatEditor はいまセッション B の下書きを表示しているので、
    // セッション A のアップロードは完了時に @file 参照をセッション B の下書きへ追加するのではなく、キャンセルされなければならない。
    rerenderChatEditor(container, { sessionId: 'session-b' });
    await act(async () => {});
    expect(signal?.aborted).toBe(true);
    expect(container.querySelector('[data-web-shell-upload-strip]')).toBeNull();

    await act(async () => {});
    expect(composerCoreState.addTags).not.toHaveBeenCalled();
  });

  // セッション切り替え後のファイル選択結果はブロックすること。
  it('blocks a picker selection after switching sessions', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({ sessionId: 'session-a' });
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;
    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });

    rerenderChatEditor(container, { sessionId: 'session-b' });
    // The target switch flushed the pending restore synchronously, handing
    // the typed query back to session A's draft BEFORE the swap persists it;
    // the later picker event must find nothing left to restore.
    //
    // 日本語
    // 対象の切り替えは保留中の復元処理を同期的に実行し、入力途中のクエリを（切り替えで保存される前に）セッション A の
    // 下書きへ戻した。後から届くファイル選択イベントには、もう復元するものが残っていてはならない。
    expect(restore).toHaveBeenCalledOnce();

    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'notes.txt')],
      configurable: true,
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledOnce();
  });

  // ファイル選択の全ファイルがローカルで弾かれたら、メンションを復元すること。
  it('restores the mention when every picker selection is locally rejected', async () => {
    const workspace = makeWorkspace(['workspace_file_upload']);
    uploadWorkspaceState.current = workspace;
    const container = renderChatEditor({});
    const input = container.querySelector<HTMLInputElement>(
      '[data-web-shell-upload-input]',
    )!;

    const restore = vi.fn();
    act(() => {
      composerCoreState.onFileUploadRequest?.('docs', restore);
    });
    const oversized = new File(['x'], 'big.bin');
    Object.defineProperty(oversized, 'size', {
      value: 50 * 1024 * 1024 + 1,
    });
    Object.defineProperty(input, 'files', {
      value: [oversized],
      configurable: true,
    });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    // Nothing was queued, so the picker closed without any upload and the
    // consumed restore must give the typed query back.
    //
    // 日本語
    // 何もキューに積まれなかったので、ファイル選択はアップロード無しで閉じた。使われた復元処理は入力途中のクエリを返さなければならない。
    expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledTimes(1);
  });

  // 【補足】「修飾付き（qualified）」アップロード先の検証。daemon が 'workspace_qualified_rest_core' 機能を持つ場合、
  // client.workspaceByCwd(cwd) で cwd ごとのクライアントを得て、主（primary）以外のワークスペースにもアップロードできる。
  // cwd が複数のワークスペースに一致する（曖昧）・未信頼・機能なしのときは、主ワークスペースへ黙って
  // フォールバックせず無効にすることを確認する（誤ったワークスペースへの書き込みを防ぐ安全策）。
  describe('qualified upload targeting', () => {
    const makeQualifiedWorkspace = (
      features: string[],
      workspaces: Array<{ cwd: string; primary: boolean; trusted: boolean }>,
    ) => {
      const qualifiedClient = { uploadWorkspaceFile: vi.fn() };
      qualifiedClient.uploadWorkspaceFile.mockResolvedValue({
        kind: 'file_upload',
        path: 'report.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
      const workspaceByCwd = vi.fn(() => qualifiedClient);
      const workspace = {
        client: { uploadWorkspaceFile: vi.fn(), workspaceByCwd },
        capabilities: {
          features,
          limits: { maxWorkspaceFileUploadBytes: 50 * 1024 * 1024 },
          workspaces,
        },
      };
      return { workspace, qualifiedClient, workspaceByCwd };
    };
    const qualifiedFeatures = [
      'workspace_file_upload',
      'workspace_qualified_rest_core',
    ];
    const primaryAndSecondary = [
      { cwd: '/workspace', primary: true, trusted: true },
      { cwd: '/secondary', primary: false, trusted: true },
    ];

    // cwd が信頼済みのワークスペースに一致したら、修飾付きクライアント経由でアップロードすること。
    it('routes the upload through the qualified client for a trusted cwd match', async () => {
      const { workspace, qualifiedClient, workspaceByCwd } =
        makeQualifiedWorkspace(qualifiedFeatures, primaryAndSecondary);
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).not.toBeNull();
      const editor = container.querySelector(
        '[data-web-shell-composer-editor]',
      )!;

      dispatchDrag(
        editor,
        'drop',
        ['Files'],
        [new File(['abc'], 'report.txt')],
      );
      chooseDropAction('upload');
      await act(async () => {});

      expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
      expect(qualifiedClient.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
      expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
    });

    // qualified-rest 機能が無ければ無効のままであること。
    it('stays disabled without the qualified-rest capability', () => {
      const { workspace } = makeQualifiedWorkspace(
        ['workspace_file_upload'],
        primaryAndSecondary,
      );
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).toBeNull();
    });

    // cwd が複数のワークスペースに一致する場合は無効のままであること。
    it('stays disabled when the cwd matches more than one workspace', () => {
      const { workspace } = makeQualifiedWorkspace(qualifiedFeatures, [
        { cwd: '/secondary', primary: false, trusted: true },
        { cwd: '/secondary', primary: false, trusted: true },
      ]);
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).toBeNull();
    });

    // 一致したワークスペースが未信頼なら無効のままであること。
    it('stays disabled when the matching workspace is untrusted', () => {
      const { workspace } = makeQualifiedWorkspace(qualifiedFeatures, [
        { cwd: '/workspace', primary: true, trusted: true },
        { cwd: '/secondary', primary: false, trusted: false },
      ]);
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({ atWorkspaceCwd: '/secondary' });
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).toBeNull();
    });

    // 対象のワークスペースが切り替わった後のファイル選択アップロードはブロックすること。
    it('blocks a picker upload after the target workspace switched', async () => {
      const { workspace, qualifiedClient } = makeQualifiedWorkspace(
        qualifiedFeatures,
        primaryAndSecondary,
      );
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({});
      const input = container.querySelector<HTMLInputElement>(
        '[data-web-shell-upload-input]',
      )!;

      // The picker opens against the primary target, then the workspace
      // selection switches while the OS picker (which does not block the
      // page) is still open.
      //
      // 日本語
      // ファイル選択は主ワークスペースを対象として開かれ、その後 OS のファイル選択（ページをブロックしない）が開いたまま
      // ワークスペースの選択が切り替わる。
      act(() => {
        composerCoreState.onFileUploadRequest?.('docs');
      });
      rerenderChatEditor(container, { atWorkspaceCwd: '/secondary' });
      // Premise pin: the switched-to target keeps the input mounted; an
      // unmounted input would make the dispatch below vacuous.
      //
      // 日本語
      // 前提の固定: 切り替え先の対象でもファイル入力はマウントされたまま。アンマウントされていると、下のイベント送信が無意味（vacuous）になってしまう。
      expect(
        container.querySelector('[data-web-shell-upload-input]'),
      ).not.toBeNull();

      Object.defineProperty(input, 'files', {
        value: [new File(['abc'], 'notes.txt')],
        configurable: true,
      });
      let inputValue = 'C:\\fakepath\\notes.txt';
      Object.defineProperty(input, 'value', {
        configurable: true,
        get: () => inputValue,
        set: (next: string) => {
          inputValue = next;
        },
      });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {});

      // Positive control: the handler ran (it always clears the input), so
      // the negative assertions prove the stale-target guard blocked it.
      //
      // 日本語
      // 陽性対照: ハンドラは実行された（必ず入力をクリアする）ので、否定のアサーションは古い対象のガードがアップロードを止めたことを証明している。
      expect(input.value).toBe('');
      expect(workspace.client.uploadWorkspaceFile).not.toHaveBeenCalled();
      expect(qualifiedClient.uploadWorkspaceFile).not.toHaveBeenCalled();
    });

    // 古い対象のガードがファイル選択をブロックしたとき、メンションのクエリを復元すること。
    it('restores the mention query when the stale-target guard blocks the picker', async () => {
      const { workspace, qualifiedClient } = makeQualifiedWorkspace(
        qualifiedFeatures,
        primaryAndSecondary,
      );
      uploadWorkspaceState.current = workspace;
      const container = renderChatEditor({});
      const input = container.querySelector<HTMLInputElement>(
        '[data-web-shell-upload-input]',
      )!;

      const restore = vi.fn();
      act(() => {
        composerCoreState.onFileUploadRequest?.('docs', restore);
      });
      rerenderChatEditor(container, { atWorkspaceCwd: '/secondary' });

      Object.defineProperty(input, 'files', {
        value: [new File(['abc'], 'notes.txt')],
        configurable: true,
      });
      let inputValue = 'C:\\fakepath\\notes.txt';
      Object.defineProperty(input, 'value', {
        configurable: true,
        get: () => inputValue,
        set: (next: string) => {
          inputValue = next;
        },
      });
      act(() => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {});

      expect(qualifiedClient.uploadWorkspaceFile).not.toHaveBeenCalled();
      // The guard blocked the upload, but the deleted mention query must
      // come back instead of vanishing silently.
      //
      // 日本語
      // ガードはアップロードを止めたが、削除したメンションのクエリは黙って消えるのではなく戻ってこなければならない。
      expect(restore).toHaveBeenCalledTimes(1);
    });
  });
});

// 【補足】Workflow モード（複数ステップの作業手順＝ワークフローとしてエージェントを動かすモード）の切り替え UI の検証。
// workflowMode は requested（要求）/ available（利用可能）/ effective（実際に有効）の 3 状態を持ち、
// workflowModeStatus は daemon がこの機能をサポートしているか（'ready' / 'unsupported' 等）を表す。
// ＋メニュー内の項目、ON 中のチップ、＋メニューが無いホスト向けのスイッチ表示を確認する。
describe('ChatEditor Workflow mode', () => {
  const ready = {
    workflowModeStatus: 'ready' as const,
    workflowMode: { requested: true, available: true, effective: true },
  };
  const workflowSwitch = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(
      '[data-web-shell-workflow-switch] [role="switch"]',
    );

  // Workflow を＋メニューへ移し、応答の実行中でも使えるようにすること。
  it('moves Workflow into the menu and keeps it usable during a running response', async () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      ...ready,
      isRunning: true,
      disabled: true,
      visibleToolbarActions: ['addMenu', 'plan', 'workflowMode', 'model'],
      onTogglePlan: vi.fn(),
      onWorkflowModeChange,
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-add-menu-trigger"]',
    )!;
    expect(trigger.disabled).toBe(false);
    await act(async () =>
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      ),
    );
    const portal = mounted.find(
      (entry) => entry.container === container,
    )!.portalRoot;
    const control = portal.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-workflow"]',
    )!;
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.getAttribute('data-disabled')).toBeNull();
    expect(
      portal.querySelector('[data-testid="composer-add-menu-file"]'),
    ).toBeNull();
    await act(async () => control.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(composerCoreState.submitText).not.toHaveBeenCalled();
  });

  // Workflow が要求されている間は、応答の途中でも解除可能なチップを表示すること。
  it('shows a dismissible chip while Workflow is requested, even mid-response', () => {
    const onWorkflowModeChange = vi.fn();
    const props = {
      ...ready,
      isRunning: true,
      disabled: true,
      visibleToolbarActions: ['addMenu', 'workflowMode', 'model'] as const,
      onWorkflowModeChange,
    };
    const container = renderChatEditor(props);
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.getAttribute('aria-disabled')).toBeNull();
    expect(chip.hasAttribute('data-unavailable')).toBe(false);
    act(() => chip.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);

    rerenderChatEditor(container, {
      ...props,
      workflowMode: { requested: false, available: true, effective: false },
    });
    expect(
      container.querySelector('[data-web-shell-workflow-chip]'),
    ).toBeNull();
  });

  // 要求したモードが利用できない間も、チップは解除可能のまま印を付けて表示すること。
  it('keeps the chip dismissible but marked while the requested mode is unavailable', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      workflowModeStatus: 'ready',
      workflowMode: {
        requested: true,
        available: false,
        effective: false,
        reason: 'workflow_unavailable',
      },
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    expect(chip.hasAttribute('data-unavailable')).toBe(true);
    act(() => chip.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  // Workflow の書き込み（設定変更）が保留中の間は、チップを inert（操作不能）にすること。
  it('makes the chip inert while a Workflow write is pending', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      ...ready,
      workflowModePending: true,
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    act(() => chip.click());
    expect(onWorkflowModeChange).not.toHaveBeenCalled();
  });

  // フォーカス中のチップが消えたら、コンポーザーへフォーカスを渡すこと。
  it('hands focus to the composer when the focused chip goes away', () => {
    const props = {
      ...ready,
      visibleToolbarActions: ['addMenu', 'workflowMode'] as const,
      onWorkflowModeChange: vi.fn(),
    };
    const container = renderChatEditor(props);
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-workflow-chip]',
    )!;
    act(() => chip.focus());
    composerCoreState.focus.mockClear();
    rerenderChatEditor(container, {
      ...props,
      workflowMode: { requested: false, available: true, effective: false },
    });
    expect(composerCoreState.focus).toHaveBeenCalled();
  });

  // ホストが＋メニューを除外したときは、Workflow をスイッチとして残すこと。
  it('keeps a Workflow switch when the host excludes the add menu', () => {
    const container = renderChatEditor({
      ...ready,
      visibleToolbarActions: ['workflowMode', 'model'],
    });
    expect(
      container.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-workflow-chip]'),
    ).toBeNull();
    expect(workflowSwitch(container)).not.toBeNull();
  });

  // ホストが＋メニューを自前で持つ場合も、スイッチから Workflow を解除できること。
  it('keeps Workflow dismissible from the switch when the host owns the add menu', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      ...ready,
      customization: { hostOwnsAddMenu: true },
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    expect(
      container.querySelector('[data-testid="composer-add-menu-trigger"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-workflow-chip]'),
    ).toBeNull();
    const control = workflowSwitch(container)!;
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(control.disabled).toBe(false);
    act(() => control.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  // ホストがスイッチから Workflow を再び ON にできること。
  it('lets the host turn Workflow back on from the switch', () => {
    const onWorkflowModeChange = vi.fn();
    const container = renderChatEditor({
      workflowModeStatus: 'ready',
      workflowMode: { requested: false, available: true, effective: false },
      customization: { hostOwnsAddMenu: true },
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange,
    });
    const control = workflowSwitch(container)!;
    expect(control.getAttribute('aria-checked')).toBe('false');
    act(() => control.click());
    expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  // ＋メニューが Workflow 項目を持っている間はスイッチを出さないこと。
  it('keeps no switch while the add menu holds the Workflow entry', () => {
    const container = renderChatEditor({
      ...ready,
      visibleToolbarActions: ['addMenu', 'workflowMode'],
      onWorkflowModeChange: vi.fn(),
    });
    expect(workflowSwitch(container)).toBeNull();
  });

  // Workflow が $name（許可かつ対応 / ホストが除外 / 非対応 / 未通知）のとき、開いたメニューを確認すること。
  it.each([
    {
      name: 'allowed and supported',
      allowWorkflow: true,
      status: 'ready' as const,
      visible: true,
    },
    {
      name: 'excluded by the host',
      allowWorkflow: false,
      status: 'ready' as const,
      visible: false,
    },
    {
      name: 'unsupported',
      allowWorkflow: true,
      status: 'unsupported' as const,
      visible: false,
    },
    {
      name: 'not reported',
      allowWorkflow: true,
      status: undefined,
      visible: false,
    },
  ])(
    'checks the opened menu when Workflow is $name',
    async ({ allowWorkflow, status, visible }) => {
      const onWorkflowModeChange = vi.fn();
      const container = renderChatEditor({
        ...ready,
        workflowModeStatus: status,
        visibleToolbarActions: allowWorkflow
          ? ['addMenu', 'workflowMode']
          : ['addMenu'],
        onWorkflowModeChange,
      });
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-add-menu-trigger"]',
      )!;
      await act(async () =>
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        ),
      );
      const portal = mounted.find(
        (entry) => entry.container === container,
      )!.portalRoot;
      expect(portal.querySelector('[role="menu"]')).not.toBeNull();
      const row = portal.querySelector<HTMLElement>(
        '[data-testid="composer-add-menu-workflow"]',
      );
      expect(Boolean(row)).toBe(visible);
      if (row) {
        expect(row.getAttribute('role')).toBe('menuitemcheckbox');
        expect(row.getAttribute('aria-checked')).toBe('true');
        await act(async () => row.click());
        await act(
          async () => new Promise((resolve) => setTimeout(resolve, 50)),
        );
        expect(onWorkflowModeChange).toHaveBeenCalledExactlyOnceWith(false);
      } else {
        expect(onWorkflowModeChange).not.toHaveBeenCalled();
      }
    },
  );
});

// 【補足】composerIntegrations（ホストが注入する音声ボタン・ライブ音声・ブランチピッカー）の境界の検証。
// 指定された部品だけが描画され、指定が無ければ何も描画されないこと（Web Shell 本体がそれらの実装に依存しないこと）を確認する。
describe('ChatEditor composerIntegrations boundary', () => {
  // composerIntegrations が渡されなければ、音声・ライブ音声・ブランチピッカーを省くこと。
  it('omits voice, live voice, and branch picker when composerIntegrations is not provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice', 'gitBranch'],
      gitBranch: 'main',
      composerIntegrations: undefined,
    });

    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="branch-picker"]')).toBeNull();
    expect(
      container.querySelector('[data-toolbar-measure="gitBranch:expanded"]'),
    ).toBeNull();
  });

  // BranchPickerPopover が無くても、gitModeIntent が与えられれば GitModePopover は描画すること。
  it('still renders GitModePopover when gitModeIntent is provided without BranchPickerPopover', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['gitBranch'],
      gitBranch: 'main',
      gitModeIntent: { mode: 'current' },
      onGitModeIntentChange: vi.fn(),
      composerIntegrations: undefined,
    });

    expect(container.querySelector('[data-testid="branch-picker"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="git-mode-chip"]'),
    ).not.toBeNull();
  });

  // VoiceButton だけが渡されたら、音声ボタンだけを注入すること。
  it('injects only the voice button when only VoiceButton is provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      composerIntegrations: { VoiceButton: TestVoiceButton },
    });

    expect(
      container.querySelector('[data-testid="voice-button"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
  });

  // LiveVoiceButton だけが渡されたら、ライブ音声だけを注入すること。
  it('injects only live voice when only LiveVoiceButton is provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      composerIntegrations: { LiveVoiceButton: TestLiveVoiceButton },
    });

    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
  });

  // BranchPickerPopover だけが渡されたら、ブランチピッカーだけを注入すること。
  it('injects only the branch picker when only BranchPickerPopover is provided', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice', 'gitBranch'],
      gitBranch: 'main',
      composerIntegrations: { BranchPickerPopover: TestBranchPickerPopover },
    });

    expect(
      container.querySelector('[data-testid="branch-picker"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="live-voice-button"]'),
    ).toBeNull();
  });

  // VoiceButton の統合が外されたら、録音中の状態をリセットすること。
  it('resets active voice state when VoiceButton integration is removed', () => {
    const container = renderChatEditor({
      visibleToolbarActions: ['voice'],
      composerIntegrations: TEST_COMPOSER_INTEGRATIONS,
    });
    const entry = mounted.find((item) => item.container === container)!;

    act(() => voiceButtonState.onActiveChange?.(true));
    const submitBefore = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submitBefore.disabled).toBe(false);

    renderChatEditorInto(entry.root, entry.portalRoot, {
      visibleToolbarActions: ['voice'],
      composerIntegrations: undefined,
    });

    expect(container.querySelector('[data-testid="voice-button"]')).toBeNull();
    const submitAfter = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(submitAfter.disabled).toBe(true);
  });
});
