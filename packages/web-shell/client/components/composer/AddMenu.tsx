// 【補足】このファイルの役割: チャット入力欄（コンポーザー）左下の「＋」ボタンから開く追加メニュー。
// ファイル添付/アップロード、ワークスペース内ファイル・拡張機能（extensions）・MCP サーバーへの参照（@メンション）挿入、
// スキルの先頭挿入、/btw、Plan モード切り替え、Workflow モード切り替えなどをまとめて提供する。
// 呼び出し元: components/ChatEditor.tsx（<AddMenu ... /> を描画し、各コールバックを渡す）。
// 表示形態は 2 種類:
//   - デスクトップ: Radix の DropdownMenu（サブメニューで検索 UI を展開）
//   - モバイル（mobileActions 指定時）: 下から出る Drawer。page 状態で「ルート/ファイル/拡張/MCP/スキル/コマンド」を切り替える
// 参照候補の検索は hooks/useAtMentionSources.ts のプロバイダー（@ 補完と同じ仕組み）を再利用している。
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import {
  ArrowLeftIcon,
  AudioLinesIcon,
  BlocksIcon,
  CameraIcon,
  FileTextIcon,
  GitBranchIcon,
  HistoryIcon,
  ImageIcon,
  MessageCircleQuestionIcon,
  PaperclipIcon,
  PlugIcon,
  PlusIcon,
  SlashIcon,
  SparklesIcon,
  TerminalIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type { CommandInfo } from '../../adapters/types';
import {
  getSlashCommandCompletionResult,
  type SkillInfo,
} from '../../completions/slashCompletion';
import type { CommandDisplayCategoryOrder } from '../../utils/commandDisplay';
import type {
  WebShellAtProvider,
  WebShellComposerTag,
} from '../../customization';
import {
  createBuiltinProviderCache,
  createComposerTagForItem,
  createExtensionProvider,
  createFileProvider,
  createMcpResourcesProvider,
  escapeAtReferenceText,
  EXTENSIONS_PROVIDER_ID,
  FILE_PROVIDER_ID,
  sanitizeInsertText,
} from '../../hooks/useAtMentionSources';
import type {
  AtMentionItem,
  AtMentionWorkspaceActions,
  BuiltinProviderCache,
} from '../../hooks/useAtMentionSources';
import { ModeIcon } from '../ModeIcon';
import {
  getWorkflowModeControlState,
  type WorkflowModeControlOptions,
} from '../workflow-mode-control-state';
import { Button } from '../ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '../ui/drawer';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import styles from '../ChatEditor.module.css';
import menuStyles from './AddMenu.module.css';

// 【補足】主なプロップ:
// - availabilityKey: ワークスペース/接続先が変わったことを示すキー。変わるとメニューを閉じキャッシュを捨てる
// - addFileAvailable / uploadAvailable: 「添付（参照として送る）」と「アップロード（ワークスペースへ保存）」の可否
// - onAddFiles: ファイル選択後に呼ばれる。destination で添付かアップロードかを区別する
// - getWorkspaceActions: 参照検索に使うワークスペース操作（ファイル一覧・拡張/MCP の状態取得）を返す関数
// - mobileActions: 指定されるとモバイル用 Drawer 表示になり、コマンド一覧・履歴・シェルモード切替なども出す
// - commandsOnly: モバイルで「/」ボタンとして使い、最初からコマンド一覧ページを開く
export interface AddMenuProps {
  disabled?: boolean;
  availabilityKey: string;
  addFileAvailable: boolean;
  uploadAvailable: boolean;
  onAddFiles: (files: File[], destination: 'attach' | 'upload') => void;
  onFilePickerCancel: () => void;
  onInsertReference: (tag: WebShellComposerTag) => void;
  onPrependSkill: (invocation: string) => void;
  getWorkspaceActions: () => AtMentionWorkspaceActions | undefined;
  skills: readonly SkillInfo[];
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  /**
   * Plan is chosen rarely, so its entry lives here rather than on the toolbar.
   * Omitted when the host has not enabled Plan.
   *
   * 日本語
   * Plan モードはめったに選ばれないので、ツールバーではなくこのメニューに項目を置く。
   * ホストが Plan を有効にしていない場合は省略される。
   */
  plan?: AddMenuPlanControl;
  workflow?: WorkflowModeControlOptions;
  btw?: { onSelect: () => void; disabledReason?: string };
  mobileActions?: {
    commands: readonly CommandInfo[];
    categoryOrder?: CommandDisplayCategoryOrder;
    onHistory: () => void;
    onToggleShell: () => void;
    shellMode: boolean;
    onLiveVoice?: () => void;
  };
  commandsOnly?: boolean;
  simpleMode?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export interface AddMenuPlanControl {
  checked: boolean;
  /** Mode controls are busy; the row says so, as no row is disabled silently. （モード切替が処理中であることを示す。黙って無効化される行が無いよう、行にその旨を表示する） */
  disabled?: boolean;
  onToggle: () => void;
}

// 【補足】モバイル Drawer 内で表示中のページ。文字列リテラルのユニオン型（Java の enum 相当）。
type MobilePage =
  | 'root'
  | 'files'
  | 'extensions'
  | 'mcp'
  | 'skills'
  | 'commands';

// 【補足】検索入力のデバウンス時間（ミリ秒）。打鍵ごとにワークスペース検索を走らせないための待ち時間。
const ADD_MENU_SEARCH_DEBOUNCE_MS = 150;
const ACTION_ROW_CLASS =
  'min-h-[52px] gap-[10px] rounded-[10px] p-[6px] font-normal';

// 【補足】メニュー行の中身（アイコン + ラベル + 説明）を描く表示専用コンポーネント。
function ActionContent({
  icon,
  label,
  description,
  descriptionId,
}: {
  icon: ReactNode;
  label: string;
  description?: string;
  descriptionId?: string;
}) {
  return (
    <>
      <span className={menuStyles.iconTile} aria-hidden="true">
        {icon}
      </span>
      <span className={menuStyles.actionText}>
        <span className={menuStyles.actionLabel}>{label}</span>
        {description && (
          <span id={descriptionId} className={menuStyles.description}>
            {description}
          </span>
        )}
      </span>
    </>
  );
}

function PlanIndicator({ checked }: { checked: boolean }) {
  // Keep the menu row as the only interactive control.
  // （訳）メニュー行だけを操作可能な要素にする（このトグル風の見た目は aria-hidden の飾りにすぎない）。
  return (
    <span
      className={menuStyles.toggleTrack}
      data-checked={checked}
      aria-hidden="true"
    >
      <span className={menuStyles.toggleThumb} />
    </span>
  );
}

// 【補足】参照候補（ファイル/拡張機能/MCP サーバー）を検索して選ぶサブメニュー。
// provider.search() で候補を取得し、選ぶと createComposerTagForItem() で入力欄用のタグを作って onInsertReference に渡す。
// ディレクトリを選んだ場合（allowDirectories）は挿入せず、そのパスを検索語にして中へ潜る。
function SearchableProviderSubmenu({
  provider,
  onInsertReference,
  placeholder,
  testIdPrefix,
  allowDirectories = false,
  emptyMessage,
  autoFocusSearch = false,
  mobile = false,
}: {
  provider: WebShellAtProvider;
  onInsertReference: (tag: WebShellComposerTag) => void;
  placeholder?: string;
  testIdPrefix: string;
  allowDirectories?: boolean;
  emptyMessage?: string;
  autoFocusSearch?: boolean;
  mobile?: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<readonly AtMentionItem[]>([]);
  const [searched, setSearched] = useState(false);
  const [failed, setFailed] = useState(false);
  // 【補足】requestRef: 進行中の検索リクエストの連番と中断用 AbortController。
  // 新しい検索を始めるときは前のリクエストを abort し、連番が一致しない古い結果は捨てる（競合状態の防止）。
  const requestRef = useRef<{ id: number; abort: AbortController | null }>({
    id: 0,
    abort: null,
  });
  const inputRef = useRef<HTMLInputElement | null>(null);

  // 【補足】検索 effect。query が変わるたびに:
  //   1. 前回リクエストを中断し、表示状態をリセット
  //   2. 検索語があれば 150ms デバウンス、空なら即時（0ms）に provider.search() を実行
  //   3. 結果が届いた時点で中断済み/古い連番なら無視し、そうでなければ候補を反映
  // クリーンアップでタイマーを解除するので、デバウンス中の入力変更は前の検索を発射しない。
  useEffect(() => {
    const state = requestRef.current;
    state.abort?.abort();
    setSearched(false);
    setFailed(false);
    const requestId = ++state.id;
    const abort = new AbortController();
    state.abort = abort;
    const timer = setTimeout(
      () => {
        void provider
          .search({ query, signal: abort.signal })
          .then((results) => {
            if (abort.signal.aborted || requestId !== requestRef.current.id) {
              return;
            }
            // Only built-in providers are wired here; they emit
            // AtMentionItem, which the WebShellAtProvider interface widens
            // to WebShellAtItem. Drill-in and upload items carry no
            // insertText, which is what makes them non-pickable here.
            //
            // 日本語
            // ここに接続されるのは組み込みプロバイダーだけで、それらは AtMentionItem を返す
            // （WebShellAtProvider インターフェースはそれを WebShellAtItem に広げている）。
            // 掘り下げ用やアップロード用の項目は insertText を持たないので、ここでは選択できない。
            // 【補足】`as` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
            const mentionItems = results as readonly AtMentionItem[];
            setItems(
              mentionItems.filter(
                (item) =>
                  Boolean(item.insertText) ||
                  (allowDirectories && item.kind === 'directory'),
              ),
            );
            setSearched(true);
          })
          .catch(() => {
            if (abort.signal.aborted || requestId !== requestRef.current.id) {
              return;
            }
            setItems([]);
            setSearched(true);
            setFailed(true);
          });
      },
      query ? ADD_MENU_SEARCH_DEBOUNCE_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [allowDirectories, provider, query]);

  // 【補足】アンマウント時に進行中の検索を中断する（クリーンアップ関数だけを返す effect）。
  useEffect(() => () => requestRef.current.abort?.abort(), []);
  useEffect(() => {
    if (autoFocusSearch) inputRef.current?.focus();
  }, [autoFocusSearch]);

  // 【補足】候補の選択。ディレクトリなら「パス/」を検索語にして再検索、それ以外は参照タグを作って挿入する。
  const pick = (item: AtMentionItem) => {
    if (item.kind === 'directory' && item.targetPath) {
      setQuery(`${item.targetPath}/`);
      setSearched(false);
      setFailed(false);
      return;
    }
    const insert = item.insertText ?? '';
    if (!insert) return;
    const tag = createComposerTagForItem(provider.id, item, insert);
    if (tag) {
      onInsertReference(tag);
    }
  };

  return (
    <div
      className={
        mobile
          ? 'flex w-full flex-col gap-2'
          : 'flex w-52 max-w-[min(calc(100vw-1rem),var(--radix-dropdown-menu-content-available-width))] flex-col gap-1 p-1 sm:w-72'
      }
    >
      {placeholder ? (
        <input
          ref={inputRef}
          value={query}
          placeholder={placeholder}
          aria-label={placeholder}
          autoCapitalize={mobile ? 'off' : undefined}
          autoCorrect={mobile ? 'off' : undefined}
          spellCheck={mobile ? false : undefined}
          enterKeyHint={mobile ? 'search' : undefined}
          data-testid={`${testIdPrefix}-search`}
          onChange={(event) => setQuery(event.target.value)}
          className={
            mobile
              ? 'h-11 rounded-md border bg-background px-3 text-base outline-none'
              : 'h-7 rounded-md border bg-background px-2 text-sm outline-none'
          }
        />
      ) : null}
      {failed ? (
        <div className="px-1.5 py-1 text-xs text-destructive">
          {t('composerAdd.loadError')}
        </div>
      ) : !searched ? (
        <div className="px-1.5 py-1 text-xs text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : items.length === 0 ? (
        <div
          className="px-1.5 py-1 text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-none`}
        >
          {emptyMessage ?? t('composerAdd.noResults')}
        </div>
      ) : (
        <div className="max-h-64 overflow-y-auto">
          {items.map((item) => {
            const content = (
              <span className="flex min-w-0 flex-col">
                <span
                  className={mobile ? '[overflow-wrap:anywhere]' : 'truncate'}
                >
                  {item.label}
                </span>
                {(provider.id === EXTENSIONS_PROVIDER_ID
                  ? item.detail
                  : item.description) && provider.id !== FILE_PROVIDER_ID ? (
                  <span
                    className="truncate text-xs text-muted-foreground"
                    title={
                      provider.id === EXTENSIONS_PROVIDER_ID
                        ? item.detail
                        : item.description
                    }
                  >
                    {provider.id === EXTENSIONS_PROVIDER_ID
                      ? item.detail
                      : item.description}
                  </span>
                ) : null}
              </span>
            );
            return mobile ? (
              <Button
                key={item.id}
                variant="ghost"
                className="h-auto min-h-11 w-full justify-start whitespace-normal text-left"
                data-testid={`${testIdPrefix}-item`}
                onClick={() => pick(item)}
              >
                {content}
              </Button>
            ) : (
              <DropdownMenuItem
                key={item.id}
                data-testid={`${testIdPrefix}-item`}
                onSelect={(event) => {
                  if (item.kind === 'directory') event.preventDefault();
                  pick(item);
                }}
              >
                {content}
              </DropdownMenuItem>
            );
          })}
        </div>
      )}
    </div>
  );
}

// 【補足】追加メニュー本体。状態の要点:
// - open / page: メニューの開閉とモバイルのページ
// - pendingCloseActionRef: 「メニューが閉じてフォーカスが戻った後に実行する処理」。Radix の onCloseAutoFocus で
//   実行し、フォーカス復帰と入力欄への挿入がぶつからないようにしている
// - fileInputRef: 非表示の <input type="file">。pickFiles() でプログラム的に click() してファイル選択を開く
// - cacheRef: 参照検索結果のキャッシュ。メニューを開くたび、および availabilityKey 変更時に作り直す
export function AddMenu({
  disabled,
  availabilityKey,
  addFileAvailable,
  uploadAvailable,
  onAddFiles,
  onFilePickerCancel,
  onInsertReference,
  onPrependSkill,
  getWorkspaceActions,
  skills,
  onSkillsOpenChange,
  skillsLoading,
  skillsLoadError,
  skillsLoaded = false,
  plan,
  workflow,
  btw,
  mobileActions,
  commandsOnly = false,
  simpleMode = false,
  onOpenChange,
}: AddMenuProps) {
  const { t, language } = useI18n();
  const workflowDescriptionId = useId();
  const actionDescriptionId = useId();
  const workflowControl = workflow
    ? getWorkflowModeControlState(workflow, language)
    : null;
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<MobilePage>('root');
  const [commandQuery, setCommandQuery] = useState('');
  const [referenceSearchAutoFocus, setReferenceSearchAutoFocus] =
    useState(false);
  const [fileInputGeneration, setFileInputGeneration] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const filePickerPendingRef = useRef(false);
  const availabilityKeyRef = useRef(availabilityKey);
  const fileDestinationRef = useRef<'attach' | 'upload'>('attach');
  const pendingCloseActionRef = useRef<(() => void) | null>(null);
  const cacheRef = useRef<BuiltinProviderCache>(createBuiltinProviderCache());
  const getCache = useCallback(() => cacheRef.current, []);

  // 【補足】ファイル選択ダイアログのキャンセルを検知する。<input type="file"> の 'cancel' イベント
  // （比較的新しい DOM イベント）を購読し、親（ChatEditor）にフォーカス復帰などを任せる。
  // fileInputGeneration が変わると input 要素が作り直されるので、再購読が必要になる。
  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const handleCancel = () => {
      filePickerPendingRef.current = false;
      onFilePickerCancel();
    };
    input.addEventListener('cancel', handleCancel);
    return () => input.removeEventListener('cancel', handleCancel);
  }, [fileInputGeneration, onFilePickerCancel]);

  // 【補足】接続先（ワークスペース等）が切り替わったら、開いているメニューを閉じ、キャッシュ・ページ・
  // ファイル入力を初期化する。古いワークスペースの検索結果や選択中のファイルが新しい接続先に流れ込むのを防ぐ。
  useEffect(() => {
    if (availabilityKeyRef.current === availabilityKey) return;
    availabilityKeyRef.current = availabilityKey;
    const restoreFocus = open || filePickerPendingRef.current;
    filePickerPendingRef.current = false;
    cacheRef.current = createBuiltinProviderCache();
    setOpen(false);
    pendingCloseActionRef.current = null;
    setPage('root');
    setReferenceSearchAutoFocus(false);
    setFileInputGeneration((generation) => generation + 1);
    if (restoreFocus) onFilePickerCancel();
  }, [availabilityKey, onFilePickerCancel, open]);

  // Availability is recomputed on every open so the menu reflects the
  // current workspace without subscribing to it.
  // （訳）利用可否はメニューを開くたびに計算し直す。こうすることで、ワークスペースの変化を購読しなくても
  // 現在のワークスペースの状態がメニューに反映される。
  const availability = useMemo(() => {
    const actions = open ? getWorkspaceActions() : undefined;
    return {
      referenceFile: Boolean(actions?.globWorkspace ?? actions?.listDirectory),
      extensions: Boolean(actions?.loadExtensionsStatus),
      mcp: Boolean(actions?.loadMcpStatus),
      skills: Boolean(onSkillsOpenChange) || skills.length > 0,
    };
  }, [open, getWorkspaceActions, onSkillsOpenChange, skills.length]);
  const anyAvailable =
    addFileAvailable ||
    uploadAvailable ||
    availability.referenceFile ||
    availability.extensions ||
    availability.mcp ||
    availability.skills;

  // 【補足】参照用のプロバイダー群。@ 補完（hooks/useAtMentionSources.ts）と同じ生成関数を使い、
  // ラベル/説明は空文字にしてこのメニューの表示に合わせている。ファイル用は最後の true でディレクトリ閲覧を許可する。
  const referenceFileProvider = useMemo(
    () =>
      createFileProvider(
        getWorkspaceActions,
        () => '.',
        getCache,
        '',
        '',
        () => null,
        true,
      ),
    [getWorkspaceActions, getCache],
  );

  const extensionsProvider = useMemo(
    () => createExtensionProvider(getWorkspaceActions, getCache, '', ''),
    [getWorkspaceActions, getCache],
  );

  const mcpProvider = useMemo(() => {
    const base = createMcpResourcesProvider(
      getWorkspaceActions,
      getCache,
      '',
      '',
      (count) => t('mcp.resourceCount', { count }),
    );
    return {
      ...base,
      // ponytail: MCP stops at the server level. The Web Shell backend
      // ignores resource-level references, so servers that expose resources
      // are coerced to plain server inserts instead of a dead drill-in
      // (design doc, Constraint #1). Upgrade path: end-to-end resource refs.
      //
      // 日本語
      // ponytail: MCP はサーバー単位で止める。Web Shell のバックエンドはリソース単位の参照を無視するので、
      // リソースを公開しているサーバーも、使えない掘り下げ項目ではなく単純な「サーバー参照の挿入」に変換する
      // （設計ドキュメント「制約 #1」）。将来の拡張方針: リソース参照をエンドツーエンドで対応させる。
      // 【補足】挿入テキストは `@mcp:<サーバー名> `。サーバー名は sanitize と escape を通して @ 参照の構文を壊さないようにする。
      async search(params: Parameters<(typeof base)['search']>[0]) {
        const results = await base.search(params);
        return (results as readonly AtMentionItem[]).map((item) => {
          if (item.kind !== 'mcp-server' || !item.serverName) return item;
          const safeName = sanitizeInsertText(item.serverName);
          return {
            ...item,
            id: `mcp-server-ref:${item.serverName}`,
            kind: 'insert',
            insertText: `@mcp:${escapeAtReferenceText(safeName)} `,
          };
        });
      },
    };
  }, [getWorkspaceActions, getCache, t]);

  // 【補足】メニューが閉じたら（またはアンマウント時に）スキル一覧の読み込み状態を親へ「閉じた」と通知する。
  useEffect(() => {
    if (!open) onSkillsOpenChange?.(false);
    return () => onSkillsOpenChange?.(false);
  }, [open, onSkillsOpenChange]);

  // 【補足】開くたびにキャッシュ・保留アクション・ページ・コマンド検索語をリセットする。
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      cacheRef.current = createBuiltinProviderCache();
      pendingCloseActionRef.current = null;
      setPage(commandsOnly ? 'commands' : 'root');
      setCommandQuery('');
    }
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  // 【補足】ファイルが選ばれたときの処理。value を空にしておくことで、同じファイルを続けて選んでも change が発火する。
  // 選択中に可否が変わった場合に備え、送り先（attach/upload）の可否を再確認してから onAddFiles を呼ぶ。
  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    const destination = fileDestinationRef.current;
    filePickerPendingRef.current = false;
    event.target.value = '';
    if (
      files.length > 0 &&
      (destination === 'attach' ? addFileAvailable : uploadAvailable)
    ) {
      onAddFiles(files, destination);
    }
  };

  const pickFiles = (destination: 'attach' | 'upload') => {
    fileDestinationRef.current = destination;
    filePickerPendingRef.current = true;
    fileInputRef.current?.click();
  };

  // 【補足】モバイル用のファイル選択。写真/カメラは accept="image/*"、カメラは capture="environment"（背面カメラ）を付ける。
  const pickMobileFiles = (kind: 'photos' | 'camera' | 'attach' | 'upload') => {
    const input = fileInputRef.current;
    if (!input) return;
    input.accept = kind === 'photos' || kind === 'camera' ? 'image/*' : '';
    input.multiple = kind !== 'camera';
    if (kind === 'camera') input.setAttribute('capture', 'environment');
    else input.removeAttribute('capture');
    pickFiles(kind === 'upload' ? 'upload' : 'attach');
    setOpen(false);
  };

  // 【補足】以下の 3 つは「メニューを閉じてから実行する」ための薄いラッパー。実際の実行は onCloseAutoFocus で行う。
  const insertReference = (tag: WebShellComposerTag) => {
    pendingCloseActionRef.current = () => onInsertReference(tag);
    setOpen(false);
  };

  const prependSkill = (invocation: string) => {
    pendingCloseActionRef.current = () => onPrependSkill(invocation);
    setOpen(false);
  };

  const closeAndRun = (action: () => void) => {
    pendingCloseActionRef.current = action;
    setOpen(false);
  };

  // 【補足】モバイルのコマンドページ用の候補計算。まず通常のスラッシュ補完（名前一致）を使い、
  // 一致が無ければコマンドの説明文に検索語を含むものを候補にする（説明文検索へのフォールバック）。
  // シェルモード中はスラッシュコマンドを使わないので空配列。
  const matchingCommands = useMemo(() => {
    if (!mobileActions || mobileActions.shellMode) return [];
    const query = commandQuery.trim().replace(/^\/+/, '');
    const commands = [...mobileActions.commands];
    const text = `/${query}`;
    const result = getSlashCommandCompletionResult(
      text,
      text.length,
      commands,
      [...skills],
      language,
      t,
      mobileActions.categoryOrder,
      true,
    );
    if (result?.items.length || !query) return result?.items ?? [];
    const descriptionMatches = commands.filter((command) =>
      command.description.toLowerCase().includes(query.toLowerCase()),
    );
    return (
      getSlashCommandCompletionResult(
        '/',
        1,
        descriptionMatches,
        [...skills],
        language,
        t,
        mobileActions.categoryOrder,
        true,
      )?.items ?? []
    );
  }, [commandQuery, mobileActions, skills, language, t]);
  const pageLabels: Record<MobilePage, string> = {
    root: t('composerAdd.trigger'),
    files: t('composerAdd.referenceFile.label'),
    extensions: t('composerAdd.extensions.label'),
    mcp: t('composerAdd.mcp.label'),
    skills: t('composerAdd.skills.label'),
    commands: t('composerMobile.commands'),
  };
  const pageDescriptions = {
    files: t('composerAdd.referenceFile.description'),
    extensions: t('composerAdd.extensions.description'),
    mcp: t('composerAdd.mcp.description'),
    skills: t('composerAdd.skills.description'),
  };
  const mobileRowClass =
    'h-auto min-h-11 w-full justify-start whitespace-normal text-left';

  // 【補足】描画の分岐: mobileActions があれば Drawer（モバイル）、無ければ DropdownMenu（デスクトップ）。
  // どちらも onCloseAutoFocus で pendingCloseActionRef の処理を実行し、その場合はフォーカス復帰を
  // preventDefault して、実行する処理（入力欄への挿入など）側にフォーカス制御を任せる。
  // 隠し <input type="file"> は key={fileInputGeneration} で、接続先が変わると作り直される。

  return (
    <>
      {mobileActions ? (
        <Drawer
          open={open}
          onOpenChange={handleOpenChange}
          shouldScaleBackground={false}
        >
          <DrawerTrigger asChild>
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.addMenuBtn}`}
              disabled={disabled && !workflowControl}
              aria-label={
                commandsOnly
                  ? t('composerMobile.commands')
                  : t('composerAdd.trigger')
              }
              data-testid="composer-add-menu-trigger"
              onClick={(event) => event.stopPropagation()}
            >
              {commandsOnly ? <SlashIcon size={18} /> : <PlusIcon size={18} />}
            </button>
          </DrawerTrigger>
          <DrawerContent
            aria-describedby={undefined}
            data-web-shell-mobile-add-menu
            className="pb-[max(1rem,env(safe-area-inset-bottom))]"
            onClick={(event) => event.stopPropagation()}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => {
              const action = pendingCloseActionRef.current;
              pendingCloseActionRef.current = null;
              if (action) {
                event.preventDefault();
                action();
              }
            }}
          >
            <div className="flex items-center gap-2 px-3 py-2">
              {page !== 'root' && !commandsOnly && (
                <Button
                  variant="ghost"
                  className="size-11"
                  aria-label={t('common.back')}
                  onClick={() => {
                    setPage('root');
                    onSkillsOpenChange?.(false);
                  }}
                >
                  <ArrowLeftIcon />
                </Button>
              )}
              <DrawerTitle className="flex-1">{pageLabels[page]}</DrawerTitle>
              <Button
                variant="ghost"
                className="size-11"
                aria-label={t('common.close')}
                onClick={() => setOpen(false)}
              >
                <XIcon />
              </Button>
            </div>
            <div className="min-h-0 overflow-y-auto px-3" data-vaul-no-drag>
              {page === 'root' && (
                <div className="flex flex-col gap-1">
                  {!disabled &&
                    simpleMode &&
                    !anyAvailable &&
                    !workflowControl && (
                      <div
                        className="p-3 text-muted-foreground"
                        data-testid="composer-add-menu-empty"
                      >
                        {t('composerAdd.emptyState')}
                      </div>
                    )}
                  {!disabled && addFileAvailable && (
                    <>
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        onClick={() => pickMobileFiles('photos')}
                      >
                        <ActionContent
                          icon={<ImageIcon />}
                          label={t('composerMobile.photos')}
                        />
                      </Button>
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        onClick={() => pickMobileFiles('camera')}
                      >
                        <ActionContent
                          icon={<CameraIcon />}
                          label={t('composerMobile.camera')}
                        />
                      </Button>
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        onClick={() => pickMobileFiles('attach')}
                      >
                        <ActionContent
                          icon={<PaperclipIcon />}
                          label={t('composerMobile.files')}
                        />
                      </Button>
                    </>
                  )}
                  {!disabled && uploadAvailable && (
                    <Button
                      variant="ghost"
                      className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                      onClick={() => pickMobileFiles('upload')}
                    >
                      <ActionContent
                        icon={<UploadIcon />}
                        label={t('composer.dropChoice.upload')}
                      />
                    </Button>
                  )}
                  {(
                    [
                      ['files', availability.referenceFile, FileTextIcon],
                      ['extensions', availability.extensions, BlocksIcon],
                      ['mcp', availability.mcp, PlugIcon],
                      [
                        'skills',
                        availability.skills && !mobileActions.shellMode,
                        SparklesIcon,
                      ],
                    ] as const
                  )
                    .filter(([, available]) => !disabled && available)
                    .map(([id, , Icon]) => (
                      <Button
                        key={id}
                        data-testid={`composer-add-menu-${id === 'files' ? 'reference-file' : id}`}
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        aria-label={pageLabels[id]}
                        aria-describedby={`${actionDescriptionId}-${id}`}
                        onClick={() => {
                          setPage(id);
                          if (id === 'skills') onSkillsOpenChange?.(true);
                        }}
                      >
                        <ActionContent
                          icon={<Icon />}
                          label={pageLabels[id]}
                          description={pageDescriptions[id]}
                          descriptionId={`${actionDescriptionId}-${id}`}
                        />
                      </Button>
                    ))}
                  {!disabled && !simpleMode && (
                    <>
                      <div
                        className={`my-1 border-t ${menuStyles.mobileSeparator}`}
                      />
                      {!mobileActions.shellMode &&
                        mobileActions.commands.length > 0 && (
                          <Button
                            variant="ghost"
                            className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                            onClick={() => setPage('commands')}
                          >
                            <ActionContent
                              icon={<SlashIcon />}
                              label={t('composerMobile.commands')}
                            />
                          </Button>
                        )}
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        onClick={() => closeAndRun(mobileActions.onHistory)}
                      >
                        <ActionContent
                          icon={<HistoryIcon />}
                          label={t('composerMobile.history')}
                        />
                      </Button>
                      <Button
                        variant="ghost"
                        className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                        onClick={() => closeAndRun(mobileActions.onToggleShell)}
                      >
                        <ActionContent
                          icon={<TerminalIcon />}
                          label={t(
                            mobileActions.shellMode
                              ? 'quickActions.exitShellMode'
                              : 'quickActions.shellMode',
                          )}
                        />
                      </Button>
                      {mobileActions.onLiveVoice && (
                        <Button
                          variant="ghost"
                          className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                          onClick={() =>
                            closeAndRun(mobileActions.onLiveVoice!)
                          }
                        >
                          <ActionContent
                            icon={<AudioLinesIcon />}
                            label={t('live.open')}
                          />
                        </Button>
                      )}
                    </>
                  )}
                  {!disabled && btw && !simpleMode && (
                    <Button
                      variant="ghost"
                      className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                      disabled={Boolean(btw.disabledReason)}
                      data-testid="composer-add-menu-btw"
                      onClick={() => closeAndRun(btw.onSelect)}
                    >
                      <span className={menuStyles.iconTile} aria-hidden="true">
                        <MessageCircleQuestionIcon />
                      </span>
                      <span className={menuStyles.actionText}>
                        <span className={menuStyles.actionLabel}>
                          {t('composerAdd.btw.label')}
                        </span>
                        <span className={menuStyles.description}>
                          {btw.disabledReason ??
                            t('composerAdd.btw.description')}
                        </span>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        /btw
                      </span>
                    </Button>
                  )}
                  {!disabled && plan && !simpleMode && (
                    <Button
                      variant="ghost"
                      className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                      aria-label={t('composerAdd.plan.label')}
                      aria-describedby={`${actionDescriptionId}-plan${plan.disabled ? '-busy' : ''}`}
                      aria-pressed={plan.checked}
                      disabled={plan.disabled}
                      data-testid="composer-add-menu-plan"
                      onClick={() => closeAndRun(plan.onToggle)}
                    >
                      <ActionContent
                        icon={<ModeIcon mode="plan" />}
                        label={t('composerAdd.plan.label')}
                        description={t('composerAdd.plan.description')}
                        descriptionId={`${actionDescriptionId}-plan`}
                      />
                      {plan.disabled && (
                        <span
                          id={`${actionDescriptionId}-plan-busy`}
                          className="text-xs text-muted-foreground"
                        >
                          {t('composerAdd.plan.busy')}
                        </span>
                      )}
                      <PlanIndicator checked={plan.checked} />
                    </Button>
                  )}
                  {workflowControl && (
                    <Button
                      variant="ghost"
                      className={`${mobileRowClass} ${ACTION_ROW_CLASS}`}
                      aria-label={workflowControl.messages.label}
                      aria-describedby={workflowDescriptionId}
                      title={workflowControl.description}
                      aria-pressed={Boolean(workflowControl.mode?.requested)}
                      aria-busy={workflowControl.pending || undefined}
                      disabled={workflowControl.disabled}
                      data-testid="composer-add-menu-workflow"
                      data-workflow-state={workflowControl.status}
                      onClick={() =>
                        closeAndRun(() =>
                          workflow?.onWorkflowModeChange?.(
                            !workflowControl.mode?.requested,
                          ),
                        )
                      }
                    >
                      <span className={menuStyles.iconTile} aria-hidden="true">
                        <GitBranchIcon />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-left">
                        <span className={menuStyles.actionLabel}>
                          Workflow{workflowControl.mode?.requested ? ' ✓' : ''}
                        </span>
                        <span id={workflowDescriptionId} className="sr-only">
                          {workflowControl.description}
                        </span>
                      </span>
                    </Button>
                  )}
                </div>
              )}
              {(page === 'files' ||
                page === 'extensions' ||
                page === 'mcp') && (
                <SearchableProviderSubmenu
                  key={page}
                  mobile
                  provider={
                    page === 'files'
                      ? referenceFileProvider
                      : page === 'extensions'
                        ? extensionsProvider
                        : mcpProvider
                  }
                  onInsertReference={insertReference}
                  allowDirectories={page === 'files'}
                  placeholder={
                    page === 'files'
                      ? t('composerAdd.referenceFile.searchPlaceholder')
                      : undefined
                  }
                  emptyMessage={
                    page === 'extensions'
                      ? t('composerAdd.extensions.empty')
                      : page === 'mcp'
                        ? t('composerAdd.mcp.empty')
                        : undefined
                  }
                  testIdPrefix={`composer-add-menu-${page === 'files' ? 'reference-file' : page}`}
                />
              )}
              {page === 'skills' && !mobileActions.shellMode && (
                <>
                  {(skillsLoading ||
                    skillsLoadError ||
                    (skillsLoaded && skills.length === 0)) && (
                    <div role="status" className="p-3 text-muted-foreground">
                      {t(
                        skillsLoading
                          ? 'skills.loading'
                          : skillsLoadError
                            ? 'composerAdd.loadError'
                            : 'composerAdd.noResults',
                      )}
                    </div>
                  )}
                  {skills.map((skill) => (
                    <Button
                      key={skill.name}
                      data-testid="composer-add-menu-skills-item"
                      variant="ghost"
                      className={mobileRowClass}
                      onClick={() => prependSkill(`/${skill.name}`)}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span>/{skill.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {skill.description}
                        </span>
                      </span>
                    </Button>
                  ))}
                </>
              )}
              {page === 'commands' && (
                <div className="flex min-h-0 flex-col">
                  <input
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="search"
                    className="sticky top-0 z-10 shrink-0 mb-2 h-11 w-full rounded-md border bg-background px-3 text-base"
                    value={commandQuery}
                    aria-label={t('composerMobile.searchCommands')}
                    placeholder={t('composerMobile.searchCommands')}
                    onChange={(event) => setCommandQuery(event.target.value)}
                  />
                  {matchingCommands.length === 0 && (
                    <div role="status" className="p-3 text-muted-foreground">
                      {t('composerAdd.noResults')}
                    </div>
                  )}
                  {matchingCommands.map((command) => (
                    <Button
                      key={command.id}
                      variant="ghost"
                      className={mobileRowClass}
                      onClick={() => prependSkill(command.apply.trimEnd())}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span>{command.label}</span>
                        {command.argumentHint && (
                          <span className="text-xs text-muted-foreground">
                            {command.argumentHint}
                          </span>
                        )}
                        {command.section && (
                          <span className="text-xs text-muted-foreground">
                            {command.section}
                          </span>
                        )}
                        <span className="text-xs text-muted-foreground">
                          {command.detail}
                        </span>
                      </span>
                    </Button>
                  ))}
                </div>
              )}
            </div>
          </DrawerContent>
        </Drawer>
      ) : (
        <DropdownMenu modal={false} open={open} onOpenChange={handleOpenChange}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.addMenuBtn}`}
              disabled={disabled && !workflowControl}
              aria-label={t('composerAdd.trigger')}
              data-testid="composer-add-menu-trigger"
              onClick={(event) => event.stopPropagation()}
            >
              <span className={styles.toolBtnIcon}>
                <PlusIcon size={14} strokeWidth={2} />
              </span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            side="top"
            sideOffset={6}
            className="w-[320px] max-w-[calc(100vw-1rem)] p-[6px]"
            onClick={(event) => event.stopPropagation()}
            onCloseAutoFocus={(event) => {
              const pendingCloseAction = pendingCloseActionRef.current;
              pendingCloseActionRef.current = null;
              if (pendingCloseAction) {
                event.preventDefault();
                pendingCloseAction();
              }
            }}
          >
            {disabled ? null : !anyAvailable ? (
              (simpleMode || !btw) &&
              !workflowControl && (
                <DropdownMenuLabel data-testid="composer-add-menu-empty">
                  {t('composerAdd.emptyState')}
                </DropdownMenuLabel>
              )
            ) : (
              <>
                {addFileAvailable || uploadAvailable ? (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      className={ACTION_ROW_CLASS}
                      data-testid="composer-add-menu-file"
                      aria-label={t('composerAdd.file.label')}
                      aria-describedby={`${actionDescriptionId}-file`}
                    >
                      <ActionContent
                        icon={<PaperclipIcon />}
                        label={t('composerAdd.file.label')}
                        description={t('composerAdd.file.description')}
                        descriptionId={`${actionDescriptionId}-file`}
                      />
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent
                      collisionPadding={8}
                      className="w-48 max-w-[calc(100vw-1rem)] sm:w-56"
                    >
                      <DropdownMenuItem
                        disabled={!addFileAvailable}
                        data-testid="composer-add-menu-file-attach"
                        onSelect={() => pickFiles('attach')}
                      >
                        {addFileAvailable
                          ? t('composer.dropChoice.reference')
                          : t('composerAdd.file.attachDisabled')}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!uploadAvailable}
                        data-testid="composer-add-menu-file-upload"
                        onSelect={() => pickFiles('upload')}
                      >
                        {uploadAvailable
                          ? t('composer.dropChoice.upload')
                          : t('composerAdd.file.uploadDisabled')}
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                ) : null}
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className={ACTION_ROW_CLASS}
                    aria-label={pageLabels.files}
                    aria-describedby={`${actionDescriptionId}-files`}
                    disabled={!availability.referenceFile}
                    data-testid="composer-add-menu-reference-file"
                    onPointerMove={() => setReferenceSearchAutoFocus(false)}
                    onClick={() => setReferenceSearchAutoFocus(true)}
                  >
                    <ActionContent
                      icon={<FileTextIcon />}
                      label={pageLabels.files}
                      description={pageDescriptions.files}
                      descriptionId={`${actionDescriptionId}-files`}
                    />
                    {!availability.referenceFile ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                  >
                    <SearchableProviderSubmenu
                      provider={referenceFileProvider}
                      onInsertReference={insertReference}
                      placeholder={t(
                        'composerAdd.referenceFile.searchPlaceholder',
                      )}
                      testIdPrefix="composer-add-menu-reference-file"
                      allowDirectories
                      autoFocusSearch={referenceSearchAutoFocus}
                    />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className={ACTION_ROW_CLASS}
                    aria-label={pageLabels.extensions}
                    aria-describedby={`${actionDescriptionId}-extensions`}
                    disabled={!availability.extensions}
                    data-testid="composer-add-menu-extensions"
                  >
                    <ActionContent
                      icon={<BlocksIcon />}
                      label={pageLabels.extensions}
                      description={pageDescriptions.extensions}
                      descriptionId={`${actionDescriptionId}-extensions`}
                    />
                    {!availability.extensions ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                  >
                    <SearchableProviderSubmenu
                      provider={extensionsProvider}
                      onInsertReference={insertReference}
                      testIdPrefix="composer-add-menu-extensions"
                      emptyMessage={t('composerAdd.extensions.empty')}
                    />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger
                    className={ACTION_ROW_CLASS}
                    aria-label={pageLabels.mcp}
                    aria-describedby={`${actionDescriptionId}-mcp`}
                    disabled={!availability.mcp}
                    data-testid="composer-add-menu-mcp"
                  >
                    <ActionContent
                      icon={<PlugIcon />}
                      label={pageLabels.mcp}
                      description={pageDescriptions.mcp}
                      descriptionId={`${actionDescriptionId}-mcp`}
                    />
                    {!availability.mcp ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto p-0"
                  >
                    <SearchableProviderSubmenu
                      provider={mcpProvider}
                      onInsertReference={insertReference}
                      testIdPrefix="composer-add-menu-mcp"
                      emptyMessage={t('composerAdd.mcp.empty')}
                    />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub onOpenChange={onSkillsOpenChange}>
                  <DropdownMenuSubTrigger
                    className={ACTION_ROW_CLASS}
                    aria-label={pageLabels.skills}
                    aria-describedby={`${actionDescriptionId}-skills`}
                    disabled={!availability.skills}
                    data-testid="composer-add-menu-skills"
                  >
                    <ActionContent
                      icon={<SparklesIcon />}
                      label={pageLabels.skills}
                      description={pageDescriptions.skills}
                      descriptionId={`${actionDescriptionId}-skills`}
                    />
                    {!availability.skills ? (
                      <span className="text-xs text-muted-foreground">
                        {t('composerAdd.unavailable')}
                      </span>
                    ) : null}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent
                    collisionPadding={8}
                    className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] w-52 max-w-[calc(100vw-1rem)] overflow-y-auto sm:max-h-80 sm:w-80"
                  >
                    {(skillsLoading ||
                      skillsLoadError ||
                      (skillsLoaded && skills.length === 0)) && (
                      <div
                        role="status"
                        className="px-2 py-1.5 text-xs text-muted-foreground"
                      >
                        {t(
                          skillsLoading
                            ? 'skills.loading'
                            : skillsLoadError
                              ? 'composerAdd.loadError'
                              : 'composerAdd.noResults',
                        )}
                      </div>
                    )}
                    {skills.map((skill) => {
                      const invocation = `/${skill.name}`;
                      return (
                        <DropdownMenuItem
                          key={skill.name}
                          data-testid="composer-add-menu-skills-item"
                          onSelect={() => prependSkill(invocation)}
                        >
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate">{invocation}</span>
                            {skill.description ? (
                              <span className="hidden truncate text-xs text-muted-foreground sm:block">
                                {skill.description}
                              </span>
                            ) : null}
                          </span>
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </>
            )}
            {!disabled && btw && !simpleMode ? (
              <>
                <DropdownMenuSeparator className={menuStyles.separator} />
                <DropdownMenuItem
                  className={ACTION_ROW_CLASS}
                  disabled={Boolean(btw.disabledReason)}
                  data-testid="composer-add-menu-btw"
                  onSelect={() => closeAndRun(btw.onSelect)}
                >
                  <span className={menuStyles.iconTile} aria-hidden="true">
                    <MessageCircleQuestionIcon />
                  </span>
                  <span className={menuStyles.actionText}>
                    <span className={menuStyles.actionLabel}>
                      {t('composerAdd.btw.label')}
                    </span>
                    <span className={menuStyles.description}>
                      {btw.disabledReason ?? t('composerAdd.btw.description')}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">/btw</span>
                </DropdownMenuItem>
              </>
            ) : null}
            {!disabled && plan && !simpleMode ? (
              <>
                <DropdownMenuSeparator className={menuStyles.separator} />
                <DropdownMenuCheckboxItem
                  className={`${ACTION_ROW_CLASS} ${menuStyles.planRow}`}
                  checked={plan.checked}
                  disabled={plan.disabled}
                  data-testid="composer-add-menu-plan"
                  onSelect={() => closeAndRun(plan.onToggle)}
                >
                  <ActionContent
                    icon={<ModeIcon mode="plan" />}
                    label={t('composerAdd.plan.label')}
                    description={t('composerAdd.plan.description')}
                  />
                  {plan.disabled ? (
                    <span className="text-xs text-muted-foreground">
                      {t('composerAdd.plan.busy')}
                    </span>
                  ) : null}
                  <PlanIndicator checked={plan.checked} />
                </DropdownMenuCheckboxItem>
              </>
            ) : null}
            {workflowControl && (
              <>
                {!disabled && (
                  <DropdownMenuSeparator className={menuStyles.separator} />
                )}
                <DropdownMenuCheckboxItem
                  className={ACTION_ROW_CLASS}
                  checked={Boolean(workflowControl.mode?.requested)}
                  disabled={workflowControl.disabled}
                  aria-label={workflowControl.messages.label}
                  aria-describedby={workflowDescriptionId}
                  title={workflowControl.description}
                  aria-busy={workflowControl.pending || undefined}
                  data-testid="composer-add-menu-workflow"
                  data-workflow-state={workflowControl.status}
                  onSelect={() =>
                    closeAndRun(() =>
                      workflow?.onWorkflowModeChange?.(
                        !workflowControl.mode?.requested,
                      ),
                    )
                  }
                >
                  <span className={menuStyles.iconTile} aria-hidden="true">
                    <GitBranchIcon />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">Workflow</span>
                    <span
                      className="hidden truncate text-xs text-muted-foreground sm:block"
                      aria-hidden="true"
                      data-workflow-summary
                    >
                      {workflowControl.summary}
                    </span>
                    <span id={workflowDescriptionId} className="sr-only">
                      {workflowControl.description}
                    </span>
                  </span>
                </DropdownMenuCheckboxItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <input
        key={fileInputGeneration}
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={handleFileInputChange}
      />
    </>
  );
}
