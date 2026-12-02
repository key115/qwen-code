import {
  isManagedSessionSkills,
  type ManagedCreationSkillsSource,
} from './managed-creation-skills';
import { useManagedFileReferences } from './use-managed-file-references';
import { useManagedSkills } from './use-managed-skills';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import shellStyles from '../../App.module.css';
import { useI18n } from '../../i18n';
import { useManagedRecoveryText } from './managed-recovery-messages';
import {
  useManagedWorktreeReason,
  useManagedWorktreeText,
} from './managed-worktree-messages';
import { ManagedSessionWorktrees } from './ManagedSessionWorktrees';
import { ManagedWorktreePopover } from './ManagedWorktreePopover';
import { ChatEditor } from '../ChatEditor';
import type { WorkspaceSelectorOption } from '../WorkspaceSelector';
import { HostLabel } from '../workspaces/HostLabel';
import { WelcomeHeader, type WelcomeHeaderProps } from '../WelcomeHeader';
import {
  getComposerPlaceholderKey,
  getComposerPlaceholderState,
} from '../../utils/composerInputState';
import {
  useWebShellCustomization,
  type ComposerFooterRenderer,
} from '../../customization';
import { AddWorkspaceDialog } from '../dialogs/AddWorkspaceDialog';
import { WorkspaceExecutionSelect } from '../workspaces/WorkspaceExecutionSelect';
import type {
  ComposerSubmitCommit,
  EditorHandle,
} from '../../hooks/useComposerCore';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
  ManagedApprovalMode,
  ManagedSessionOptions,
  ManagedModelPreset,
  ManagedInputBlock,
  ManagedSessionSkill,
  ManagedSessionWorktreeOptions,
} from './managed-agent-provider';
import type { PromptImage, PromptFile } from '../../adapters/promptTypes';
import {
  encodeManagedInput,
  isManagedInput,
  managedInputText,
  restoreManagedAttachments,
} from './managed-input';
import {
  readManagedPending,
  saveManagedPending,
} from './managed-pending-storage';
import { isManagedInitialApprovalMode } from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';
import { RemoteWorkspaceRegistration } from './RemoteWorkspaceRegistration';
import {
  isManagedExtensionPins,
  type ManagedExtensionPin,
  type ManagedExtensionCatalog,
} from './managed-extension-types';

// 【補足】このファイルの役割: Managed エージェントで「新しい Session（タスク）を作成する」画面全体。
// - 呼び出し元: ManagedSessionsPage.tsx（Session 未選択時の新規タスク画面、および Workspace 作成ダイアログ用）。
// - 主な機能:
//   1. Workspace（作業ディレクトリのバインディング）一覧の取得と選択、作業ディレクトリ（cwdRelative）の指定
//   2. 新しい Workspace の作成（空の Workspace／既存 Workspace 内のディレクトリ／ローカルディレクトリの取り込み）
//   3. リモート Workspace 登録（RemoteWorkspaceRegistration）、Git worktree モード（ManagedWorktreePopover）
//   4. モデル・承認モード（approval mode）・プランモード・スキル・拡張機能（extension）の選択
//   5. 最初のプロンプト付きで Session を作成（binding.createSession / createEmpty）し、作成結果を検証
// - 信頼性のための設計: 作成要求（PendingCreation）は送信前に IndexedDB（managed-pending-storage.ts）へ保存し、
//   冪等性キー（idempotencyKey）付きで送る。通信が途切れても再読み込み後に同じキーで再試行・結果確認できるので、
//   Session が二重に作られたり、作られたのに画面が見失ったりしない。Workspace 作成の意図は sessionStorage に保存する。
// - directInput（binding.createSession がある）ならチャット入力欄（ChatEditor）形式、
//   そうでなければ従来のフォーム形式で表示する。

// 【補足】確認待ちの Session 作成要求。sessionId はサーバーが受け付けた後に記録される
// （sessionId があれば「作成済み・結果の読み戻し待ち」、無ければ「受付が未確認」）。
interface PendingCreation {
  agentId: string;
  modelId?: string;
  workspaceId: string;
  cwdRelative: string;
  input: ManagedInputBlock[];
  clientId: string;
  idempotencyKey: string;
  sessionId?: string;
  approvalMode?: ManagedApprovalMode;
  planMode?: boolean;
  skills?: ManagedSessionSkill[];
  extensionPins?: ManagedExtensionPin[];
  worktree?: { baseRef?: string };
}

// 【補足】確認待ちの Workspace 作成要求。作成元の種類で項目が変わる:
// - 空の Workspace: displayName と idempotencyKey のみ
// - 既存 Workspace 内のディレクトリ: sourceWorkspaceId + cwdRelative
// - ローカルディレクトリの取り込み: localPath（絶対パス）
interface PendingWorkspace {
  displayName: string;
  idempotencyKey: string;
  sourceWorkspaceId?: string;
  cwdRelative?: string;
  localPath?: string;
}

// 【補足】Workspace 名の検証: 1〜128 文字で、制御文字（Unicode の Cc カテゴリ）を含まないこと。
function validWorkspaceName(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value);
}

// 【補足】sessionStorage に保存された Workspace 作成要求を読み出して厳密に検証する。
// nodeId / path / operationId を含むものは RemoteWorkspaceRegistration 側の形式なので拒否する
// 【推測】旧版の保存データ（リモート登録の意図）との取り違えを防ぐため。不正なら undefined。
function readPendingWorkspace(key: string): PendingWorkspace | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value !== 'object' || !value) return undefined;
    const item = value as Record<string, unknown>;
    if (
      typeof item['displayName'] === 'string' &&
      item['displayName'] === item['displayName'].trim() &&
      validWorkspaceName(item['displayName']) &&
      typeof item['idempotencyKey'] === 'string' &&
      item['idempotencyKey'].length > 0 &&
      item['idempotencyKey'].length <= 128 &&
      ((item['sourceWorkspaceId'] === undefined &&
        item['cwdRelative'] === undefined) ||
        (typeof item['sourceWorkspaceId'] === 'string' &&
          typeof item['cwdRelative'] === 'string')) &&
      (item['localPath'] === undefined ||
        (typeof item['localPath'] === 'string' &&
          item['localPath'].startsWith('/') &&
          item['sourceWorkspaceId'] === undefined &&
          item['cwdRelative'] === undefined)) &&
      !('nodeId' in item) &&
      !('path' in item) &&
      !('operationId' in item)
    ) {
      return {
        displayName: item['displayName'],
        idempotencyKey: item['idempotencyKey'],
        sourceWorkspaceId: item['sourceWorkspaceId'] as string | undefined,
        cwdRelative: item['cwdRelative'] as string | undefined,
        localPath: item['localPath'] as string | undefined,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

// 【補足】保存済みの Session 作成要求を検証して PendingCreation に変換する。restored が渡されれば
// （IndexedDB から読んだ値）それを、無ければ sessionStorage の値を使う。各項目の型・形式を 1 つずつ確認し、
// 1 つでも不正なら undefined（壊れたデータで誤った Session を作らないため）。
function readPending(
  key: string,
  restored?: unknown,
): PendingCreation | undefined {
  try {
    const value: unknown =
      restored ?? JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value !== 'object' || !value) return undefined;
    const item = value as Record<string, unknown>;
    const input = item['input'];
    const worktree = item['worktree'];
    if (
      typeof item['agentId'] !== 'string' ||
      (item['modelId'] !== undefined &&
        (typeof item['modelId'] !== 'string' || !item['modelId'].trim())) ||
      typeof item['workspaceId'] !== 'string' ||
      typeof item['cwdRelative'] !== 'string' ||
      typeof item['clientId'] !== 'string' ||
      typeof item['idempotencyKey'] !== 'string' ||
      (item['approvalMode'] !== undefined &&
        !isManagedInitialApprovalMode(item['approvalMode'])) ||
      (item['planMode'] !== undefined &&
        typeof item['planMode'] !== 'boolean') ||
      (item['skills'] !== undefined &&
        !isManagedSessionSkills(item['skills'])) ||
      (item['extensionPins'] !== undefined &&
        !isManagedExtensionPins(item['extensionPins'])) ||
      (worktree !== undefined &&
        (typeof worktree !== 'object' ||
          worktree === null ||
          Array.isArray(worktree) ||
          Object.keys(worktree).some((key) => key !== 'baseRef') ||
          ('baseRef' in worktree &&
            (typeof worktree.baseRef !== 'string' ||
              !worktree.baseRef.trim())))) ||
      !isManagedInput(input) ||
      (item['sessionId'] !== undefined && typeof item['sessionId'] !== 'string')
    )
      return undefined;
    return value as PendingCreation;
  } catch {
    return undefined;
  }
}

// 【補足】作成要求を IndexedDB に保存（value が undefined なら削除）。成功可否を boolean で返す。
async function savePending(
  key: string,
  value?: PendingCreation,
): Promise<boolean> {
  return saveManagedPending(key, value);
}

// 【補足】任意のエラー値を表示用文字列にする小さなヘルパー。
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】主な props:
// - provider: Managed エージェントのプロバイダー（workspaceBinding が必須）
// - creationOnly: true なら Session 作成画面を出さず、Workspace 作成ダイアログだけを使う
// - onCreated: Session 作成・検証が完了したときに (sessionId, workspaceId) で呼ばれる
// - workspaceId: 外部（URL 等）から指定された Workspace。handoff は復旧（recovery）時に別 Session から
//   引き継ぐ下書き・Workspace・モデル情報
// - interactive: false なら表示のみで操作不可
// - render*: ホストアプリが Welcome ヘッダー／フッター／入力欄フッターを差し替えるためのスロット
export function WorkspaceBindingCreator({
  provider,
  workspaceCreationOpen,
  onWorkspaceCreationOpenChange,
  onOpenLocalWorkspace,
  daemonWorkspaces,
  onSelectDaemonWorkspace,
  creationOnly = false,
  clientId,
  onCreated,
  onAbandoned,
  workspaceId: explicitWorkspaceId,
  onSelectWorkspace,
  onWorkspaceCreated,
  interactive = true,
  creationSkills,
  handoff,
  onOpenHandoffSource,
  unconfirmed,
  onUnconfirmedRetry,
  onUnconfirmedDiscard,
  renderWelcomeHeader,
  renderWelcomeFooter,
  renderComposerFooter,
  alignManagedChatWithHost = false,
}: {
  provider: ManagedAgentProvider;
  workspaceCreationOpen?: boolean;
  onWorkspaceCreationOpenChange?: (open: boolean) => void;
  onOpenLocalWorkspace?: () => void;
  daemonWorkspaces?: WorkspaceSelectorOption[];
  onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
  creationOnly?: boolean;
  clientId: string;
  onCreated: (sessionId: string, workspaceId: string) => void;
  onAbandoned?: () => void;
  workspaceId?: string;
  onSelectWorkspace?: (workspaceId: string) => void;
  onWorkspaceCreated?: (workspaceId: string) => void;
  interactive?: boolean;
  creationSkills?: ManagedCreationSkillsSource;
  // 【補足】`import('...').Type` はインライン型インポート（ファイル先頭に import を書かずに型だけ参照する構文）。
  handoff?: import('./managed-recovery-handoff').ManagedRecoveryHandoff;
  onOpenHandoffSource?: () => void;
  /**
   * The page's unconfirmed new-task prompt. This surface replaces the
   * transcript, so the notice and both actions have to live here — and its
   * editor is the only place the draft can be handed back to.
   *
   * 日本語
   * ページ側の「受付が確認できていない新規タスクのプロンプト」。この画面は会話履歴（transcript）の
   * 代わりに表示されるので、その通知と 2 つの操作（再試行・破棄）はここに置く必要がある。また、
   * 下書きを戻せる場所はこの画面の入力欄だけである。
   */
  unconfirmed?: { text: string; input?: readonly ManagedInputBlock[] };
  onUnconfirmedRetry?: () => void;
  /** Resolves false when the durable record could not be cleared. （永続化された記録を消去できなかった場合は false で解決する） */
  onUnconfirmedDiscard?: () => Promise<boolean>;
  /**
   * Host welcome renderer for the creation surface, passed through from the
   * managed page so the first screen a user reaches does not keep the built-in
   * brand header while the session view shows the host's.
   *
   * 日本語
   * 作成画面用のホスト提供 Welcome 描画関数。Managed ページから受け渡される。これにより、
   * Session 画面ではホストのヘッダーが出ているのに最初の画面だけ組み込みのブランドヘッダーが残る、
   * という不一致を防ぐ。
   */
  renderWelcomeHeader?: (props: WelcomeHeaderProps) => ReactNode;
  /**
   * Pairs with `renderWelcomeHeader` on this surface, like the managed session
   * empty state and App both keep: a host that supplies both slots gets both.
   *
   * 日本語
   * この画面で `renderWelcomeHeader` と対になるスロット。Managed Session の空状態や App と同様に、
   * 両方のスロットを渡したホストには両方が表示される。
   */
  renderWelcomeFooter?: (props: WelcomeHeaderProps) => ReactNode;
  /**
   * Host composer footer for the creation surface, passed through from the
   * managed page like the welcome slots so the first screen does not drop the
   * footer the session view shows.
   *
   * 日本語
   * 作成画面用のホスト提供の入力欄（composer）フッター。Welcome スロットと同様に Managed ページから
   * 受け渡され、Session 画面で出ているフッターが最初の画面だけ欠けることを防ぐ。
   */
  renderComposerFooter?: ComposerFooterRenderer;
  /**
   * Mirrors the managed composer: aligned hosts get the ordinary placeholder,
   * not the managed-only prompt copy.
   *
   * 日本語
   * Managed の入力欄と同じ挙動: ホストと揃える設定のときは、Managed 専用の文言ではなく
   * 通常のプレースホルダーを表示する。
   */
  alignManagedChatWithHost?: boolean;
}) {
  const { t } = useI18n();
  const { composerPlaceholders } = useWebShellCustomization();
  const recoveryText = useManagedRecoveryText();
  const worktreeText = useManagedWorktreeText();
  const worktreeReason = useManagedWorktreeReason();
  const workspaceId = explicitWorkspaceId ?? handoff?.workspaceId;
  const binding = provider.workspaceBinding!;
  // 【補足】ここから大量の state が続く。主なもの:
  // - pending / pendingRef: 確認待ちの Session 作成要求（ref は非同期処理内で最新値を読むため）
  // - pendingWorkspace / pendingWorkspaceRef: 確認待ちの Workspace 作成要求
  // - can*（canCreateWorkspace 等）/ supports*: サーバーが一覧レスポンスで通知する機能対応フラグ
  // - selected: 選択中の Workspace ID（sessionStorage に保存して再訪時に復元）
  // - cwdRelative: Workspace 内の作業ディレクトリ（相対パス）
  // - worktree*: Git worktree モードの選択状態と、サーバーから取得した利用可否
  const pendingKey = `qwen-managed-workspace-create:${provider.storageKey}`;
  const [pending, setPending] = useState(() => readPending(pendingKey));
  const pendingRef = useRef(pending);
  const workspacePendingKey = `qwen-managed-workspace-registration:${provider.storageKey}`;
  const [pendingWorkspace, setPendingWorkspace] = useState(() =>
    readPendingWorkspace(workspacePendingKey),
  );
  const pendingWorkspaceRef = useRef(pendingWorkspace);
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(
    Boolean(pendingWorkspace),
  );
  const [workspaceName, setWorkspaceName] = useState(
    pendingWorkspace?.displayName ?? '',
  );
  const [workspaceCreating, setWorkspaceCreating] = useState(false);
  const workspaceCreatingRef = useRef(false);
  const [workspaceError, setWorkspaceError] = useState<string>();
  const [canCreateWorkspace, setCanCreateWorkspace] = useState(false);
  const [canSelectDirectory, setCanSelectDirectory] = useState(false);
  const [canImportLocalDirectory, setCanImportLocalDirectory] = useState(false);
  const [directorySource, setDirectorySource] = useState('');
  const [directoryPicker, setDirectoryPicker] = useState<{
    workspaceId?: string;
    root: string;
  }>();
  const [supportsApprovalModeSelection, setSupportsApprovalModeSelection] =
    useState(false);
  const [sessionOptions, setSessionOptions] = useState<
    ManagedSessionOptions & { agentId: string }
  >();
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<string>();
  const [optionsRevision, setOptionsRevision] = useState(0);
  const [planMode, setPlanMode] = useState(false);
  const skillsSourceRef = useRef(creationSkills);
  skillsSourceRef.current = creationSkills;
  // 【補足】encoding: 入力（添付ファイル等）のエンコードや作成要求の保存中フラグ。state ではなく ref なので
  // 同じイベント内の二重送信も即座にブロックできる。
  const encoding = useRef(false);
  const [items, setItems] = useState<ManagedAgentWorkspace[]>([]);
  const selectionKey = `qwen-managed-workspace-selection:${provider.storageKey}`;
  const [selected, setSelected] = useState(() => {
    if (workspaceId) return workspaceId;
    try {
      return sessionStorage.getItem(selectionKey) ?? '';
    } catch {
      return '';
    }
  });
  const [extensionCatalog, setExtensionCatalog] =
    useState<ManagedExtensionCatalog>();
  const [extensionPins, setExtensionPins] = useState<ManagedExtensionPin[]>([]);
  // 【補足】選択中の Workspace で使える拡張機能（extension）のカタログを取得する。
  // 件数上限（256）・各 pin の形式・extensionId の重複なし、をすべて満たす場合だけ採用する
  // （不正なカタログは無視し、拡張機能の選択欄を出さない）。Workspace を変えると選択（pins）はリセット。
  useEffect(() => {
    const abort = new AbortController();
    setExtensionCatalog(undefined);
    setExtensionPins([]);
    if (selected && provider.extensions) {
      void provider.extensions
        .list(selected, { clientId, signal: abort.signal })
        .then((catalog) => {
          if (
            !abort.signal.aborted &&
            catalog.extensions.length <= 256 &&
            catalog.extensions.every((item) =>
              isManagedExtensionPins([item.pin]),
            ) &&
            new Set(catalog.extensions.map((item) => item.pin.extensionId))
              .size === catalog.extensions.length
          )
            setExtensionCatalog(catalog);
        })
        .catch(() => undefined);
    }
    return () => abort.abort();
  }, [selected, provider.extensions, clientId]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // 【補足】外部から要求された workspaceId（props）と、それを処理済みかどうか（handledWorkspaceRequest）。
  // 未処理の要求がある間は workspaceSelectionBlocked が true になり、Workspace 選択と送信を止める。
  const requestedWorkspaceRef = useRef(workspaceId);
  requestedWorkspaceRef.current = workspaceId;
  const handledWorkspaceRequest = useRef(workspaceId);
  const [selectingWorkspace, setSelectingWorkspace] = useState(false);
  const workspaceSelectionBlocked =
    selectingWorkspace ||
    Boolean(workspaceId && handledWorkspaceRequest.current !== workspaceId);
  const [cwdRelative, setCwdRelative] = useState(handoff?.cwdRelative ?? '.');
  const [worktreeMode, setWorktreeMode] = useState(Boolean(pending?.worktree));
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const [worktreePopoverOpen, setWorktreePopoverOpen] = useState(false);
  const [worktreeOptions, setWorktreeOptions] = useState<{
    source: string;
    value?: ManagedSessionWorktreeOptions;
    error?: string;
  }>();
  const [worktreeOptionsRevision, setWorktreeOptionsRevision] = useState(0);
  // 【補足】branchScope / worktreeSource は「どの (Workspace, ディレクトリ[, モード]) について取得した結果か」を
  // 表す文字列キー。取得結果に同じキーを付けて保存し、現在の選択と一致するときだけ使う
  // （選択を変えた直後に古い結果を誤用しないため）。
  // worktreeReady: worktree モードを要求していないか、要求していてサーバーが対応可と答えた場合に true。
  const branchScope = JSON.stringify([selected, cwdRelative]);
  const [branchObservation, setBranchObservation] = useState<{
    scope: string;
    branch: string | null;
  }>();
  const currentBranch =
    branchObservation?.scope === branchScope ? branchObservation.branch : null;
  const worktreeSource = JSON.stringify([selected, cwdRelative, worktreeMode]);
  const worktreeRequested = pending ? Boolean(pending.worktree) : worktreeMode;
  const worktreeReady =
    !worktreeRequested ||
    Boolean(
      worktreeOptions?.source === worktreeSource &&
        worktreeOptions.value?.supported,
    );
  const [cwdDraft, setCwdDraft] = useState<string>();
  const cwdEdited = useRef(Boolean(handoff?.cwdRelative));
  // 【補足】モデル選択: サーバー定義のプリセットが無ければ「既定モデル」1 つだけの一覧にする。
  // 初期選択は handoff 元のエージェント → バインディング既定のエージェント → 一覧先頭の順で決める。
  // 選択値はプリセットの modelId（無ければ agentId）で、そこから agentId / modelId を逆引きする。
  const modelPresets = binding.modelPresets ?? [];
  const availableModels: readonly ManagedModelPreset[] =
    modelPresets.length > 0
      ? modelPresets
      : [{ agentId: binding.agentId, label: t('managed.modelDefault') }];
  const [selectedModel, setSelectedModel] = useState(() => {
    const preferred: ManagedModelPreset =
      availableModels.find((item) => item.agentId === handoff?.agentId) ??
      (handoff?.agentId === binding.agentId
        ? { agentId: binding.agentId, label: t('managed.modelDefault') }
        : undefined) ??
      availableModels.find((item) => item.agentId === binding.agentId) ??
      availableModels[0]!;
    return preferred.modelId ?? preferred.agentId;
  });
  const selectedPreset = availableModels.find(
    (item) => (item.modelId ?? item.agentId) === selectedModel,
  );
  const agentId = selectedPreset?.agentId ?? binding.agentId;
  const modelId = selectedPreset?.modelId;

  const [nextCursor, setNextCursor] = useState<string>();
  const [supported, setSupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(true);
  // True only while a creation request is in flight. Neither `busy` (also set
  // by the pending-restore window) nor `workspaceCreating` (the add-workspace
  // flow) describes this, and the screen has no queue to report through.
  //
  // 日本語
  // 作成要求の送信中だけ true。`busy`（保存済み要求の復元中にも立つ）も `workspaceCreating`
  // （Workspace 追加フロー）もこの状態を表さず、この画面には状態を伝えるキューも無いため専用に持つ。
  const [creatingSession, setCreatingSession] = useState(false);
  const [pendingRestoreFailed, setPendingRestoreFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string>();
  const [pathError, setPathError] = useState<string>();
  const [switchTo, setSwitchTo] = useState<string>();
  const [registrationAvailable, setRegistrationAvailable] = useState(false);
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const editor = useRef<EditorHandle | null>(null);
  const acceptedCommit = useRef<ComposerSubmitCommit | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  // Commands must survive list reloads during same-identity credential refreshes.
  // 作成などのコマンドは、同一 ID のまま資格情報が更新されたときの一覧再読み込みをまたいで生き続ける必要がある
  // （そのため一覧用の lifetime とは別の AbortController を持ち、pendingKey が変わったときだけ作り直す）。
  const commandLifetime = useRef<AbortController | undefined>(undefined);
  const creationInteractive =
    Boolean(workspaceCreationOpen) || (interactive && !creationOnly);

  // 【補足】親から「Workspace 作成ダイアログを開け」と指示されたら開く。
  useEffect(() => {
    if (workspaceCreationOpen) {
      setWorkspaceDialogOpen(true);
    }
  }, [workspaceCreationOpen]);

  // 【補足】ローカル（daemon）側の Workspace 追加へ切り替える。Managed のダイアログ類を閉じて親に委ねる。
  function openLocalWorkspace() {
    if (busy || workspaceCreatingRef.current || pendingWorkspaceRef.current)
      return;
    setDirectoryPicker(undefined);
    setWorkspaceDialogOpen(false);
    onWorkspaceCreationOpenChange?.(false);
    onOpenLocalWorkspace?.();
  }

  // 【補足】マウント時（および保存キー変更時）に IndexedDB から確認待ちの作成要求を復元する。
  // 復元が終わるまで busy=true で送信を止め、失敗したら「復元失敗」表示（破棄ボタン付き）にする。
  useEffect(() => {
    const abort = new AbortController();
    commandLifetime.current = abort;
    setPendingRestoreFailed(false);
    setBusy(true);
    void readManagedPending(pendingKey).then(
      (value) => {
        if (abort.signal.aborted) return;
        const saved = readPending(pendingKey, value);
        pendingRef.current = saved;
        setPending(saved);
        if (saved?.worktree) {
          setWorktreeMode(true);
        }
        setBusy(false);
      },
      () => {
        if (!abort.signal.aborted) setPendingRestoreFailed(true);
      },
    );
    return () => abort.abort();
  }, [pendingKey]);

  // 【補足】選択中の Workspace／ディレクトリで worktree が使えるか（と現在のブランチ名）を問い合わせる。
  // 入力中の連続変更で何度も通信しないよう 200ms 遅延させる（簡易デバウンス）。
  useEffect(() => {
    if (!selected || pending || !provider.sessionWorktrees) return;
    const abort = new AbortController();
    setWorktreeOptions(undefined);
    const timer = setTimeout(() => {
      void provider
        .sessionWorktrees!.options(
          {
            workspaceId: selected,
            cwdRelative,
          },
          { clientId, signal: abort.signal },
        )
        .then(
          (value) => {
            if (!abort.signal.aborted) {
              setWorktreeOptions({ source: worktreeSource, value });
              setBranchObservation({
                scope: branchScope,
                branch: value.currentBranch ?? null,
              });
            }
          },
          (failure: unknown) => {
            if (!abort.signal.aborted) {
              setWorktreeOptions({
                source: worktreeSource,
                error: message(failure),
              });
              setBranchObservation({ scope: branchScope, branch: null });
            }
          },
        );
    }, 200);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [
    provider.sessionWorktrees,
    clientId,
    selected,
    cwdRelative,
    branchScope,
    worktreeSource,
    worktreeMode,
    pending,
    worktreeOptionsRevision,
  ]);

  useEffect(() => {
    try {
      sessionStorage.setItem(selectionKey, selected);
    } catch {
      /* Selection is advisory. （選択の保存は参考情報にすぎないので、失敗しても無視する） */
    }
  }, [selectionKey, selected]);

  // 【補足】確認待ちの作成要求を state・ref・IndexedDB の 3 か所で同時に更新する。保存失敗はエラー表示。
  async function updatePending(value?: PendingCreation) {
    const abort = commandLifetime.current;
    pendingRef.current = value;
    setPending(value);
    if (!(await savePending(pendingKey, value)) && !abort?.signal.aborted)
      setError(t('managed.workspaceStorageUnavailable'));
  }

  // 【補足】Workspace 一覧の読み込み（revision 変更＝「更新」でも再実行）。手順:
  // 1. list() で一覧と機能フラグを取得し、既定 Workspace も含めて重複除去。
  // 2. 以前選択していた Workspace があれば get() で再確認し、作業ディレクトリ既定値を反映。
  //    - Session を作れない／見つからない（404）場合は既定 Workspace に切り替える。
  //    - ただし外部から明示指定された Workspace（explicit）なら勝手に切り替えずエラーを表示する。
  // 3. 以前の選択が無ければ既定 Workspace を選ぶ。
  // 失敗時は 404=未対応、401/403=権限なし、それ以外=読み込み失敗として表示する。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setLoading(true);
    setError(undefined);
    void (async () => {
      try {
        const page = await binding.list({
          clientId,
          limit: 50,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setSupported(page.supported);
        setCanCreateWorkspace(page.canCreateWorkspace === true);
        setCanSelectDirectory(page.canSelectDirectory === true);
        setCanImportLocalDirectory(page.canImportLocalDirectory === true);
        setSupportsApprovalModeSelection(
          page.supportsApprovalModeSelection === true,
        );
        setItems([
          ...new Map(
            [
              ...page.data,
              ...(page.defaultWorkspace ? [page.defaultWorkspace] : []),
            ].map((item) => [item.workspaceId, item]),
          ).values(),
        ]);
        setNextCursor(page.nextCursor);
        const previous = selectedRef.current;
        const explicit = previous === requestedWorkspaceRef.current;
        if (previous) {
          try {
            const retained = await binding.get(previous, {
              clientId,
              signal: abort.signal,
            });
            if (abort.signal.aborted) return;
            if (retained.workspaceId !== previous)
              throw new Error(t('managed.workspaceLoadFailed'));
            if (!cwdEdited.current)
              setCwdRelative(retained.defaultCwdRelative ?? '.');
            setItems((current) => [
              ...new Map(
                [...current, retained].map((item) => [item.workspaceId, item]),
              ).values(),
            ]);
            if (!retained.canCreateSession) {
              if (explicit) {
                setError(t('managed.workspacePermission'));
                return;
              }
              setSelected(
                page.defaultWorkspace?.workspaceId !== previous
                  ? (page.defaultWorkspace?.workspaceId ?? '')
                  : '',
              );
              setCwdRelative(page.defaultWorkspace?.defaultCwdRelative ?? '.');
            }
          } catch (failure) {
            if (abort.signal.aborted) return;
            if (explicit) {
              setItems((current) =>
                current.filter((item) => item.workspaceId !== previous),
              );
              setError(
                `${t('managed.workspaceLoadFailed')} ${message(failure)}`,
              );
              return;
            }
            if (
              failure instanceof JavaManagedAgentHttpError &&
              failure.status === 404
            ) {
              setItems((current) =>
                current.filter((item) => item.workspaceId !== previous),
              );
              setSelected(
                page.defaultWorkspace?.workspaceId !== previous
                  ? (page.defaultWorkspace?.workspaceId ?? '')
                  : '',
              );
              setCwdRelative(page.defaultWorkspace?.defaultCwdRelative ?? '.');
            } else {
              setError(
                `${t('managed.workspaceLoadFailed')} ${message(failure)}`,
              );
            }
          }
        } else {
          setSelected(page.defaultWorkspace?.workspaceId ?? '');
          setCwdRelative(page.defaultWorkspace?.defaultCwdRelative ?? '.');
        }
      } catch (failure) {
        if (abort.signal.aborted) return;
        setSupported(false);
        setCanCreateWorkspace(false);
        setCanSelectDirectory(false);
        setCanImportLocalDirectory(false);
        setSupportsApprovalModeSelection(false);
        setError(
          failure instanceof JavaManagedAgentHttpError && failure.status === 404
            ? t('managed.workspaceUnsupported')
            : failure instanceof JavaManagedAgentHttpError &&
                (failure.status === 401 || failure.status === 403)
              ? t('managed.workspacePermission')
              : `${t('managed.workspaceLoadFailed')} ${message(failure)}`,
        );
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    })();
    return () => abort.abort();
  }, [binding, clientId, revision, t]);

  // 【補足】選択中エージェントの Session オプション（承認モードの候補・既定値、プランモード／スキル／
  // 添付ファイル／モデル選択への対応可否）を取得する。応答の承認モードが妥当か検証し、
  // 同じエージェントでユーザーが既に選んだモードが候補に残っていればそれを維持する。
  useEffect(() => {
    const abort = new AbortController();
    if (!supportsApprovalModeSelection) {
      setSessionOptions(undefined);
      setOptionsError(undefined);
      setOptionsLoading(false);
      return () => abort.abort();
    }
    setOptionsLoading(true);
    setOptionsError(undefined);
    void (async () => {
      try {
        if (!binding.getSessionOptions)
          throw new Error(t('managed.approvalOptionsInvalid'));
        const options = await binding.getSessionOptions(agentId, {
          clientId,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        if (
          !isManagedInitialApprovalMode(options.approvalMode) ||
          !Array.isArray(options.availableApprovalModes) ||
          !options.availableApprovalModes.every(isManagedInitialApprovalMode) ||
          !options.availableApprovalModes.includes(options.approvalMode)
        ) {
          throw new Error(t('managed.approvalOptionsInvalid'));
        }
        setSessionOptions((current) => ({
          ...options,
          agentId,
          approvalMode:
            current?.agentId === agentId &&
            options.availableApprovalModes.includes(current.approvalMode)
              ? current.approvalMode
              : options.approvalMode,
        }));
      } catch (failure) {
        if (abort.signal.aborted) return;
        setSessionOptions(undefined);
        setOptionsError(
          `${t('managed.approvalOptionsLoadFailed')} ${message(failure)}`,
        );
      } finally {
        if (!abort.signal.aborted) setOptionsLoading(false);
      }
    })();
    return () => abort.abort();
  }, [
    binding,
    clientId,
    agentId,
    supportsApprovalModeSelection,
    optionsRevision,
    t,
  ]);

  // 【補足】currentOptions は「現在のエージェント向けに取得済みのオプション」（別エージェントの古い値は使わない）。
  // スキル（useManagedSkills）と @ ファイル参照（useManagedFileReferences）は、オプションで対応が示された
  // 場合だけ有効化する。worktree モードではまだディレクトリが存在しないためファイル参照を無効にする。
  // approvalReady: 承認モード／モデル選択の準備が整ったか（整うまで送信不可）。
  const currentOptions =
    sessionOptions?.agentId === agentId ? sessionOptions : undefined;
  const supportedSkillsSource = currentOptions?.skillsSupported
    ? creationSkills
    : undefined;
  const skills = useManagedSkills(
    provider,
    clientId,
    undefined,
    supportedSkillsSource,
  );
  const fileReferences = useManagedFileReferences(
    provider,
    clientId,
    currentOptions?.inputAttachments && !worktreeRequested
      ? { workspaceId: selected, cwdRelative }
      : undefined,
  );
  const approvalReady =
    (!supportsApprovalModeSelection ||
      (!optionsLoading && Boolean(currentOptions))) &&
    (modelId === undefined || currentOptions?.modelSelectionSupported === true);
  const displayedApprovalMode = pending
    ? pending.approvalMode
    : supportsApprovalModeSelection
      ? currentOptions?.approvalMode
      : undefined;
  const composerFooterModel =
    pending?.modelId ?? pending?.agentId ?? selectedModel;
  // Background list/options/@-file fetches stay soft: hard-disabling the
  // editor during them would drop keystrokes (createOrRead does not gate on
  // these flags). Only the creation request itself is "processing" work for
  // the host override map — this screen has no turn and no queue.
  //
  // 日本語
  // バックグラウンドでの一覧／オプション／@ファイル取得中は「ソフト」な状態にとどめる。これらの間に
  // 入力欄を完全に無効化するとキー入力が失われる（createOrRead はこれらのフラグで送信を止めない）。
  // ホストのプレースホルダー上書きマップにとって「処理中（processing）」なのは作成要求そのものだけである
  // — この画面にはターンもキューも無い。
  const composerPreparing =
    busy || loading || optionsLoading || fileReferences.busy;
  const composerBlocked =
    !interactive ||
    // The prepare window and the creation request itself both set `busy`, and
    // `createOrRead` early-returns on it: without this the composer accepts a
    // prompt it will silently drop (and clear once the session is created).
    // 準備期間と作成要求の両方が `busy` を立て、`createOrRead` は busy なら即 return する。この条件が
    // 無いと、入力欄は黙って捨てられるプロンプトを受け付けてしまう（しかも Session 作成後に消去される）。
    busy ||
    workspaceSelectionBlocked ||
    workspaceCreating ||
    Boolean(pending) ||
    !approvalReady ||
    !worktreeReady ||
    worktreePopoverOpen;

  // 【補足】Workspace 一覧の次ページを読み込み、既存一覧に重複除去しながら追加する。
  async function loadMore() {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted || !nextCursor || loading) return;
    setLoading(true);
    try {
      const page = await binding.list({
        clientId,
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      setSupported(page.supported);
      setCanCreateWorkspace(page.canCreateWorkspace === true);
      setSupportsApprovalModeSelection(
        page.supportsApprovalModeSelection === true,
      );
      setItems((current) => [
        ...new Map(
          [...current, ...page.data].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setNextCursor(page.nextCursor);
    } catch (failure) {
      if (!abort.signal.aborted) setError(message(failure));
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  // 【補足】Session 作成の中心処理（入力欄の送信、フォーム送信、「再試行」ボタンから呼ばれる）。
  // 名前のとおり「作成する、または既に作成済みなら結果を読み戻す」。手順:
  // 1. 確認待ちの要求（pendingRef）が無ければ新規: 入力検証 → スキル読込・@ファイル参照の解決・
  //    添付のエンコード → PendingCreation を組み立て（新しい冪等性キー）→ IndexedDB に先に保存。
  // 2. sessionId が未記録なら createSession（初回入力あり）または createEmpty を冪等性キー付きで呼び、
  //    受け付けられた sessionId を保存する。
  // 3. getSession で作成された Session を読み戻し、要求どおり（モデル・承認モード・Workspace・worktree）か検証。
  // 4. 成功したら入力欄を確定・消去し、保存を削除して onCreated を呼ぶ。
  // 失敗時: 初回送信で明確な 4xx（408/429 を除く）なら要求を破棄して入力を直させる。
  // それ以外（通信断・5xx 等、受付済みかもしれない）は要求を保存したまま残し、再試行できるようにする。
  async function createOrRead(
    text?: string,
    commit?: ComposerSubmitCommit,
    images?: PromptImage[],
    files?: PromptFile[],
    metadata?: ComposerSubmitMetadata,
  ) {
    const abort = commandLifetime.current;
    if (
      creationOnly ||
      !abort ||
      abort.signal.aborted ||
      busy ||
      encoding.current ||
      workspaceCreatingRef.current
    )
      return;
    let attempt = pendingRef.current;
    // 【補足】未送信の保存済み要求が、現在のサーバーでは対応していない機能（承認モード・モデル選択・worktree）を
    // 含む場合は再送しない（受け付けられない要求を送らないため）。
    if (
      attempt?.approvalMode !== undefined &&
      !attempt.sessionId &&
      !supportsApprovalModeSelection
    )
      return;
    if (
      attempt?.modelId !== undefined &&
      !attempt.sessionId &&
      currentOptions?.modelSelectionSupported !== true
    )
      return;
    if (attempt?.worktree && !attempt.sessionId && !provider.sessionWorktrees)
      return;
    const firstSubmission = !attempt;
    if (!attempt) {
      if (
        loading ||
        workspaceSelectionBlocked ||
        switchTo ||
        (requestedWorkspaceRef.current &&
          handledWorkspaceRequest.current !== requestedWorkspaceRef.current)
      )
        return;
      if (
        text !== undefined &&
        !text.trim() &&
        !images?.length &&
        !files?.length
      )
        return;
      if (!approvalReady || !worktreeReady) return;
      if (
        !supported ||
        !selectedPreset ||
        !items.find(
          (item) => item.workspaceId === selected && item.canCreateSession,
        )
      ) {
        if (text !== undefined) setError(t('managed.workspaceChoose'));
        return;
      }
      let input: ManagedInputBlock[] = [];
      let skills: ManagedSessionSkill[] = [];
      const source = supportedSkillsSource;
      encoding.current = true;
      setBusy(true);
      try {
        if (source) {
          skills = await source.load(abort.signal);
          if (source !== skillsSourceRef.current)
            throw new Error(t('managed.creationSkillsSourceChanged'));
          if (!isManagedSessionSkills(skills))
            throw new Error(t('managed.creationSkillsUnavailable'));
        }
        if (text !== undefined) {
          const prepared = await fileReferences.prepareInput(
            text,
            files,
            metadata,
          );
          input = await encodeManagedInput(
            prepared.text,
            images,
            prepared.files,
          );
          fileReferences.assertCurrent();
        }
      } catch (failure) {
        setError(message(failure));
        return;
      } finally {
        encoding.current = false;
        setBusy(false);
      }
      if (abort.signal.aborted) return;
      if (source && source !== skillsSourceRef.current) {
        setError(t('managed.creationSkillsSourceChanged'));
        return;
      }
      // 【補足】作成要求を組み立てる。`...(条件 ? { key } : {})` は「条件を満たすときだけプロパティを含める」
      // スプレッド構文の定型。structuredClone は後から元配列が変更されても影響しないよう深いコピーを取る。
      attempt = {
        agentId,
        ...(modelId === undefined ? {} : { modelId }),
        workspaceId: selected,
        cwdRelative,
        ...(worktreeRequested ? { worktree: {} } : {}),
        input,
        clientId,
        idempotencyKey: managedRequestId(),
        ...(skills.length ? { skills: structuredClone(skills) } : {}),
        ...(extensionPins.length
          ? { extensionPins: structuredClone(extensionPins) }
          : {}),
        ...(supportsApprovalModeSelection && currentOptions
          ? { approvalMode: currentOptions.approvalMode }
          : {}),
        ...(planMode && currentOptions?.planModeSupported
          ? { planMode: true }
          : {}),
      };
      encoding.current = true;
      setBusy(true);
      const persisted = await savePending(pendingKey, attempt);
      encoding.current = false;
      if (abort.signal.aborted) return;
      if (!persisted) {
        setError(t('managed.workspaceStorageUnavailable'));
        setBusy(false);
        return;
      }
      pendingRef.current = attempt;
      setPending(attempt);
      acceptedCommit.current = commit;
    }
    setBusy(true);
    setError(undefined);
    setPathError(undefined);
    // Both the creation request and a read-back-only retry (a pending attempt
    // that already carries a sessionId) are "processing" for this screen: the
    // latch has to wrap the whole block, not just the createSession branch.
    //
    // 日本語
    // 作成要求も、読み戻しだけの再試行（既に sessionId を持つ確認待ち要求）も、この画面にとっては
    // 「処理中」である。そのためフラグ（creatingSession）は createSession の分岐だけでなくブロック全体を囲む必要がある。
    let creating = false;
    try {
      creating = true;
      setCreatingSession(true);
      if (!attempt.sessionId) {
        const request = {
          agentId: attempt.agentId,
          ...(attempt.modelId === undefined
            ? {}
            : { modelId: attempt.modelId }),
          workspaceId: attempt.workspaceId,
          cwdRelative: attempt.cwdRelative,
          ...(attempt.worktree ? { worktree: attempt.worktree } : {}),
          ...(attempt.skills?.length ? { skills: attempt.skills } : {}),
          ...(attempt.extensionPins === undefined
            ? {}
            : { extensionPins: attempt.extensionPins }),
          ...(attempt.approvalMode === undefined
            ? {}
            : { approvalMode: attempt.approvalMode }),
          ...(attempt.planMode === undefined
            ? {}
            : { planMode: attempt.planMode }),
        };
        const command = {
          clientId: attempt.clientId,
          idempotencyKey: attempt.idempotencyKey,
          signal: abort.signal,
        };
        // 【補足】初回入力がある場合は createSession（テキストと、ファイル・画像があれば input も送る）、
        // 無ければ空の Session を作る createEmpty を使う。保存済み要求に入力があるのに、プロバイダーが
        // createSession に対応しなくなっていたら（設定変更等）エラーにする。
        const initial = attempt.input.length > 0;
        if (initial && !binding.createSession)
          throw new Error(
            'The provider no longer supports initial Workspace input',
          );
        const admitted = initial
          ? await binding.createSession!(
              {
                ...request,
                text: managedInputText(attempt.input),
                ...(attempt.input.some(
                  (block) =>
                    block.type === 'input_file' || block.type === 'input_image',
                )
                  ? { input: attempt.input }
                  : {}),
              },
              command,
            )
          : await binding.createEmpty(request, command);
        if (abort.signal.aborted) return;
        attempt = { ...attempt, sessionId: admitted.sessionId };
        await updatePending(attempt);
        if (abort.signal.aborted) return;
      }
      const createdSessionId = attempt.sessionId;
      if (!createdSessionId)
        throw new Error('Create response is missing sessionId');
      const session = await provider.getSession(createdSessionId, {
        clientId: attempt.clientId,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      // 【補足】読み戻した Session が要求内容と一致するか検証する（プロトコル不整合の検出）。
      // 一致しなければ workspaceProtocolError を投げ、要求は保存したまま残る（下の catch の else 側）。
      if (
        session.sessionId !== createdSessionId ||
        (attempt.modelId !== undefined &&
          session.modelSelection?.modelId !== attempt.modelId) ||
        (attempt.approvalMode !== undefined &&
          session.initialApprovalMode !== attempt.approvalMode) ||
        ((modelPresets.length > 0 || session.agentId !== undefined) &&
          session.agentId !== attempt.agentId) ||
        !session.workspace ||
        session.workspace.workspaceId !== attempt.workspaceId ||
        typeof session.workspace.cwdRelative !== 'string' ||
        !session.workspace.cwdRelative ||
        (attempt.worktree &&
          (!session.worktree ||
            session.worktree.sessionId !== createdSessionId ||
            session.worktree.workspaceId !== attempt.workspaceId ||
            session.worktree.cwdRelative !== session.workspace.cwdRelative))
      ) {
        throw new Error(
          t('managed.workspaceProtocolError', {
            sessionId: createdSessionId,
          }),
        );
      }
      // 【補足】入力欄の確定: 送信時に受け取った commit コールバック（入力履歴への登録・消去）があれば呼び、
      // 無ければ（再読み込み後の再試行など）単に入力欄を消去する。
      if (attempt.input.length) {
        if (acceptedCommit.current) acceptedCommit.current();
        else editor.current?.clear();
      }
      acceptedCommit.current = undefined;
      await updatePending(undefined);
      if (abort.signal.aborted) return;
      onCreated(createdSessionId, session.workspace.workspaceId);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (
        attempt.sessionId === undefined &&
        failure instanceof JavaManagedAgentHttpError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408 &&
        failure.status !== 429 &&
        firstSubmission
      ) {
        await updatePending(undefined);
        if (abort.signal.aborted) return;
        if (failure.code === 'unsupported_approval_mode')
          setOptionsRevision((value) => value + 1);
        if (failure.code === 'invalid_cwd') setPathError(message(failure));
        else setError(message(failure));
      } else {
        await updatePending(attempt);
        if (abort.signal.aborted) return;
        setError(message(failure));
      }
    } finally {
      if (creating) setCreatingSession(false);
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  // 【補足】Workspace を選択し、作業ディレクトリをその Workspace の既定値に戻す。
  // useCallback は関数の同一性を保つ（依存値が変わらない限り同じ関数オブジェクト）ためのフック。
  const selectWorkspace = useCallback(
    (workspaceId: string, target?: ManagedAgentWorkspace) => {
      selectedRef.current = workspaceId;
      setSelected(workspaceId);
      setCwdRelative(
        (target ?? items.find((item) => item.workspaceId === workspaceId))
          ?.defaultCwdRelative ?? '.',
      );
      cwdEdited.current = false;
      onSelectWorkspace?.(workspaceId);
    },
    [items, onSelectWorkspace],
  );

  // 【補足】ユーザー操作による Workspace 切替。作業ディレクトリを既定値から変更している場合は、
  // その変更が失われるので確認ダイアログ（switchTo を設定 → 下の AlertDialog）を挟む。
  const choose = useCallback(
    (workspaceId: string, target?: ManagedAgentWorkspace) => {
      if (!workspaceId) return;
      if (workspaceId === selected) return;
      setError(undefined);
      if (
        cwdRelative !==
        (items.find((item) => item.workspaceId === selected)
          ?.defaultCwdRelative ?? '.')
      )
        setSwitchTo(workspaceId);
      else selectWorkspace(workspaceId, target);
    },
    [selected, cwdRelative, items, selectWorkspace],
  );

  // 【補足】外部（props の workspaceId）から Workspace が指定されたときの処理。
  // 読み込み・送信中などは待ち、落ち着いたら get() で権限を確認してから選択する。
  // 失敗しても指定 ID は選択状態にしてエラーを表示する（勝手に別 Workspace へ切り替えない）。
  useEffect(() => {
    if (!workspaceId) handledWorkspaceRequest.current = undefined;
    if (!workspaceId || workspaceId === handledWorkspaceRequest.current) {
      setSelectingWorkspace(false);
      return;
    }
    if (!interactive || loading || busy || pending || workspaceCreating) return;
    const abort = new AbortController();
    setSelectingWorkspace(true);
    void binding
      .get(workspaceId, { clientId, signal: abort.signal })
      .then((target) => {
        if (abort.signal.aborted) return;
        if (target.workspaceId !== workspaceId || !target.canCreateSession)
          throw new Error(t('managed.workspacePermission'));
        handledWorkspaceRequest.current = workspaceId;
        setItems((current) => [
          ...current.filter((item) => item.workspaceId !== workspaceId),
          target,
        ]);
        choose(workspaceId, target);
      })
      .catch((failure: unknown) => {
        if (abort.signal.aborted) return;
        handledWorkspaceRequest.current = workspaceId;
        setSelected(workspaceId);
        setItems((current) =>
          current.filter((item) => item.workspaceId !== workspaceId),
        );
        setError(`${t('managed.workspaceLoadFailed')} ${message(failure)}`);
      })
      .finally(() => {
        if (!abort.signal.aborted) setSelectingWorkspace(false);
      });
    return () => abort.abort();
  }, [
    workspaceId,
    interactive,
    loading,
    busy,
    pending,
    workspaceCreating,
    binding,
    clientId,
    choose,
    t,
  ]);

  // 【補足】新しい Workspace を作成する。directory を渡すとディレクトリ指定（AddWorkspaceDialog の onAdd から）、
  // 省略すると名前だけの空 Workspace（または保存済み要求の再試行）。`Omit<T, K>` は T から K を除いた型。
  // 手順: 権限・状態チェック → 新規なら要求を sessionStorage に保存 → createWorkspace（冪等性キー付き）→
  // 成功したら一覧に追加して選択し、保存を削除。初回送信で入力不正系のエラーなら保存を破棄して修正させる。
  // directory 指定時はエラーを throw して呼び出し元ダイアログにも伝える。
  async function createWorkspace(
    directory?: Omit<PendingWorkspace, 'idempotencyKey'>,
  ) {
    const abort = commandLifetime.current;
    if (
      !creationInteractive ||
      !abort ||
      abort.signal.aborted ||
      !binding.createWorkspace ||
      !((directory ?? pendingWorkspaceRef.current)?.localPath
        ? canImportLocalDirectory
        : (directory ?? pendingWorkspaceRef.current)?.sourceWorkspaceId
          ? canSelectDirectory
          : canCreateWorkspace) ||
      busy ||
      pendingRef.current ||
      workspaceCreatingRef.current
    )
      return;
    let attempt = pendingWorkspaceRef.current;
    const firstSubmission = !attempt;
    if (!attempt) {
      const displayName = (directory?.displayName ?? workspaceName).trim();
      if (!validWorkspaceName(displayName)) {
        setWorkspaceError(t('managed.newWorkspaceNameInvalid'));
        if (directory) throw new Error(t('managed.newWorkspaceNameInvalid'));
        return;
      }
      attempt = {
        ...directory,
        displayName,
        idempotencyKey: managedRequestId(),
      };
      try {
        sessionStorage.setItem(workspacePendingKey, JSON.stringify(attempt));
      } catch {
        setWorkspaceError(t('managed.workspaceStorageUnavailable'));
        if (directory)
          throw new Error(t('managed.workspaceStorageUnavailable'));
        return;
      }
      pendingWorkspaceRef.current = attempt;
      setPendingWorkspace(attempt);
      setWorkspaceName(displayName);
    }
    workspaceCreatingRef.current = true;
    setWorkspaceCreating(true);
    setWorkspaceError(undefined);
    try {
      const created = await binding.createWorkspace(
        {
          displayName: attempt.displayName,
          ...(attempt.localPath ? { localPath: attempt.localPath } : {}),
          ...(attempt.sourceWorkspaceId
            ? {
                sourceWorkspaceId: attempt.sourceWorkspaceId,
                cwdRelative: attempt.cwdRelative,
              }
            : {}),
        },
        {
          clientId,
          idempotencyKey: attempt.idempotencyKey,
          signal: abort.signal,
        },
      );
      if (abort.signal.aborted) return;
      setItems((current) => [
        ...new Map(
          [...current, created].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setSelected(created.workspaceId);
      setCwdRelative(created.defaultCwdRelative ?? '.');
      cwdEdited.current = false;
      pendingWorkspaceRef.current = undefined;
      setPendingWorkspace(undefined);
      try {
        sessionStorage.removeItem(workspacePendingKey);
      } catch {
        // A retained receipt only replays the same completed creation.
        // 削除に失敗して残った記録は、同じ完了済み作成を再生する（冪等性キーにより再作成されない）だけなので無害。
      }
      setWorkspaceName('');
      setWorkspaceDialogOpen(false);
      onSelectWorkspace?.(created.workspaceId);
      onWorkspaceCreated?.(created.workspaceId);
      onWorkspaceCreationOpenChange?.(false);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (
        firstSubmission &&
        failure instanceof JavaManagedAgentHttpError &&
        [
          'invalid_workspace_name',
          'invalid_local_directory',
          'invalid_cwd',
          'invalid_request',
          'invalid_idempotency_key',
          'workspace_creation_unavailable',
        ].includes(failure.code)
      ) {
        try {
          sessionStorage.removeItem(workspacePendingKey);
          pendingWorkspaceRef.current = undefined;
          setPendingWorkspace(undefined);
        } catch {
          // Preserve the frozen operation if local persistence cannot change.
          // ローカルの保存内容を変更できない場合は、凍結された（確認待ちの）操作をそのまま残す。
        }
      }
      setWorkspaceError(message(failure));
      if (directory) setWorkspaceDialogOpen(true);
    } finally {
      workspaceCreatingRef.current = false;
      if (!abort.signal.aborted) setWorkspaceCreating(false);
    }
  }

  // 【補足】directInput: 初回プロンプト付きで Session を作れるか（チャット入力欄 UI を使うか）。
  // 下の effect は、復旧 handoff の下書きテキストを（入力欄が空なら）一度だけ入力欄へ流し込む。
  const directInput = Boolean(binding.createSession);
  const handoffApplied = useRef(false);
  useEffect(() => {
    if (
      !handoff ||
      handoffApplied.current ||
      !directInput ||
      busy ||
      pending ||
      !editor.current
    )
      return;
    if (!editor.current.getText().trim()) editor.current.setText(handoff.text);
    handoffApplied.current = true;
  }, [handoff, directInput, busy, pending]);
  const workspaceCreationSupported = Boolean(
    (canCreateWorkspace || canSelectDirectory || canImportLocalDirectory) &&
      binding.createWorkspace,
  );

  // 【補足】ディレクトリ選択ダイアログ（AddWorkspaceDialog）を開く準備。ローカル取り込み対応ならローカルの
  // ルートを、そうでなければディレクトリ選択可能な Workspace のルートを directories() で取得する。
  // 確認待ちの Workspace 作成があれば、新たに選ばせずそのダイアログを開き直す。
  async function browseDirectories() {
    if (pendingWorkspaceRef.current) {
      setWorkspaceDialogOpen(true);
      return;
    }
    const workspaceId =
      directorySource ||
      items.find((item) => item.canSelectDirectory)?.workspaceId;
    if ((!workspaceId && !canImportLocalDirectory) || !binding.directories)
      return;
    setWorkspaceError(undefined);
    try {
      const result = await binding.directories(
        canImportLocalDirectory
          ? { localPath: '' }
          : { workspaceId: workspaceId!, cwdRelative: '.' },
        { clientId, signal: commandLifetime.current?.signal },
      );
      if (commandLifetime.current?.signal.aborted) return;
      setDirectoryPicker({
        workspaceId: canImportLocalDirectory ? undefined : workspaceId,
        root: result.root,
      });
      setWorkspaceDialogOpen(false);
    } catch (failure) {
      if (commandLifetime.current?.signal.aborted) return;
      setWorkspaceError(message(failure));
      setWorkspaceDialogOpen(true);
    }
  }

  // 【補足】ディレクトリ入力欄の補完候補を返す（AddWorkspaceDialog の onSuggest）。
  // Workspace 内ディレクトリの場合はルート配下以外を拒否し（ディレクトリトラバーサル防止）、
  // 絶対パスをルートからの相対パスに変換して問い合わせ、結果を絶対パスの候補に戻す。
  const suggestDirectories = useCallback(
    async (prefix: string) => {
      const { root, workspaceId } = directoryPicker!;
      const clean = prefix.replace(/\/+$/, '') || '/';
      if (workspaceId && clean !== root && !clean.startsWith(`${root}/`))
        throw new Error(t('managed.workspaceDirectoryScope'));
      const result = await binding.directories!(
        workspaceId
          ? {
              workspaceId,
              cwdRelative: clean.slice(root.length + 1) || '.',
            }
          : { localPath: clean },
        { clientId, signal: commandLifetime.current?.signal },
      );
      return {
        dir: workspaceId ? clean : result.root,
        sep: '/',
        truncated: result.truncated,
        suggestions: result.directories.map((item) => ({
          name: item.name,
          path: `${workspaceId ? root : result.root.replace(/\/$/, '')}/${item.cwdRelative}`,
        })),
      };
    },
    [binding, clientId, directoryPicker, t],
  );

  // 【補足】worktreeControl: Git モードのチップ（入力欄に埋め込むか、フォーム形式なら単独表示）。
  // ポップオーバーを開くたびに worktreeOptionsRevision を増やして利用可否を再取得する。
  // worktreeStatus: worktree 要求中の確認状況（確認中／利用不可＋再確認ボタン）。
  // sessionCreator: Session 作成画面本体の JSX（creationOnly でなければ描画される）。
  const worktreeControl = provider.sessionWorktrees &&
    selected &&
    interactive && (
      <ManagedWorktreePopover
        worktree={worktreeRequested}
        currentBranch={currentBranch}
        open={worktreePopoverOpen}
        onOpenChange={(open) => {
          setWorktreePopoverOpen(open);
          if (open) setWorktreeOptionsRevision((value) => value + 1);
        }}
        disabled={busy || workspaceCreating || Boolean(pending) || loading}
        onWorktreeChange={setWorktreeMode}
        onManage={() => setWorktreesOpen(true)}
      />
    );
  const worktreeStatus =
    worktreeRequested &&
    !pending &&
    (worktreeOptions?.source !== worktreeSource ? (
      <p role="status" className="text-sm text-muted-foreground">
        {worktreeText('checking')}
      </p>
    ) : worktreeOptions.error || !worktreeOptions.value?.supported ? (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <p role="alert">
          {worktreeOptions.error ??
            worktreeReason(worktreeOptions.value?.reason)}
        </p>
        <Button
          type="button"
          variant="outline"
          disabled={busy || workspaceCreating || loading}
          onClick={() => setWorktreeOptionsRevision((value) => value + 1)}
        >
          {t('managed.refresh')}
        </Button>
      </div>
    ) : null);
  const sessionCreator = (
    <div
      className={`${directInput ? shellStyles.appChatEmpty : ''} flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2`}
    >
      {unconfirmed && (
        <div className="space-y-2 text-sm" data-managed-unconfirmed>
          <p role="alert" className="text-destructive">
            {t('managed.uncertain')}
          </p>
          <div className="flex flex-wrap gap-2">
            {onUnconfirmedRetry && (
              <Button disabled={busy} onClick={onUnconfirmedRetry}>
                {t('managed.retry')}
              </Button>
            )}
            {onUnconfirmedDiscard && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={async () => {
                  if (!(await onUnconfirmedDiscard())) return;
                  // This surface owns the only editor that can take the draft
                  // back; the page's composer is not mounted here.
                  // 下書きを戻せる入力欄はこの画面が持つものだけで、ページ側の入力欄はここではマウントされていない。
                  editor.current?.setText(unconfirmed.text);
                  restoreManagedAttachments(editor.current, unconfirmed.input);
                }}
              >
                {t('managed.discard')}
              </Button>
            )}
          </div>
        </div>
      )}
      {handoff && (
        <div className="space-y-2 rounded-md border p-3 text-sm" role="status">
          <p>{recoveryText('managed.recovery.handoffNotice')}</p>
          {handoff.truncated && (
            <p>{recoveryText('managed.recovery.handoff.truncated')}</p>
          )}
          {onOpenHandoffSource && (
            <Button variant="outline" onClick={onOpenHandoffSource}>
              {recoveryText('managed.recovery.source')}
            </Button>
          )}
        </div>
      )}
      {!directInput && (
        <h2 className="text-base font-medium">
          {t('managed.workspaceCreateTitle')}
        </h2>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {pendingRestoreFailed && (
        <div>
          <p role="alert" className="text-sm text-destructive">
            {t('managed.pendingRestoreFailed')}
          </p>
          <Button
            variant="outline"
            onClick={async () => {
              const abort = commandLifetime.current;
              if (!abort || abort.signal.aborted) return;
              const discarded = await savePending(pendingKey);
              if (abort.signal.aborted) return;
              if (!discarded) {
                setError(t('managed.pendingDiscardFailed'));
                return;
              }
              pendingRef.current = undefined;
              setPending(undefined);
              setPendingRestoreFailed(false);
              setBusy(false);
              setError(undefined);
            }}
          >
            {t('managed.discard')}
          </Button>
        </div>
      )}
      {directInput && pathError && (
        <p role="alert" className="text-sm text-destructive">
          {pathError}
        </p>
      )}
      {loading && <p role="status">{t('managed.loading')}</p>}
      {supportsApprovalModeSelection && optionsLoading && !pending && (
        <p role="status">{t('managed.approvalOptionsLoading')}</p>
      )}
      {supportsApprovalModeSelection && optionsError && !pending && (
        <div className="flex items-center gap-2 text-sm">
          <p role="alert" className="text-destructive">
            {optionsError}
          </p>
          <Button
            variant="outline"
            disabled={!interactive || optionsLoading}
            onClick={() => setOptionsRevision((value) => value + 1)}
          >
            {t('managed.refresh')}
          </Button>
        </div>
      )}
      {!loading && !supported && !error && (
        <p role="status">{t('managed.workspaceUnsupported')}</p>
      )}
      {!loading && supported && !items.length && !error && (
        <p role="status">{t('managed.workspaceEmpty')}</p>
      )}
      {pendingWorkspace && !workspaceDialogOpen && (
        <Button
          variant="outline"
          disabled={!interactive || busy || Boolean(pending)}
          onClick={() => setWorkspaceDialogOpen(true)}
        >
          {t('managed.newWorkspaceResume')}
        </Button>
      )}
      {!directInput && worktreeControl}
      {!directInput && worktreeStatus}
      {extensionCatalog?.supported &&
        extensionCatalog.extensions.length > 0 && (
          <fieldset
            className="my-2 grid gap-2 text-sm"
            disabled={busy || !!pending}
          >
            <legend>{t('managed.extensions.title')}</legend>
            {extensionCatalog.extensions.map((entry) => (
              <div key={entry.pin.extensionId} className="grid gap-1">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={
                      extensionPins.length >= 32 &&
                      !extensionPins.some(
                        (pin) => pin.extensionId === entry.pin.extensionId,
                      )
                    }
                    checked={extensionPins.some(
                      (pin) => pin.extensionId === entry.pin.extensionId,
                    )}
                    onChange={(event) =>
                      setExtensionPins((old) =>
                        event.target.checked
                          ? old.length < 32 &&
                            !old.some(
                              (pin) =>
                                pin.extensionId === entry.pin.extensionId,
                            )
                            ? [...old, entry.pin]
                            : old
                          : old.filter(
                              (pin) =>
                                pin.extensionId !== entry.pin.extensionId,
                            ),
                      )
                    }
                  />
                  {entry.manifest.name} {entry.manifest.version}
                </label>
                {extensionPins.some(
                  (pin) => pin.extensionId === entry.pin.extensionId,
                ) && (
                  <label className="flex items-center gap-2">
                    {t('managed.extensions.settingsRevision')}
                    <Input
                      type="number"
                      min={1}
                      max={Number.MAX_SAFE_INTEGER}
                      aria-label={`${t('managed.extensions.settingsRevision')}: ${entry.manifest.name}`}
                      value={
                        extensionPins.find(
                          (pin) => pin.extensionId === entry.pin.extensionId,
                        )?.settingsRevision ?? ''
                      }
                      onChange={(event) => {
                        const value = event.target.value;
                        if (
                          value &&
                          (!/^[1-9][0-9]*$/.test(value) ||
                            !Number.isSafeInteger(Number(value)))
                        )
                          return;
                        setExtensionPins((old) =>
                          old.map((pin) =>
                            pin.extensionId === entry.pin.extensionId
                              ? {
                                  ...pin,
                                  settingsRevision: value
                                    ? Number(value)
                                    : undefined,
                                }
                              : pin,
                          ),
                        );
                      }}
                    />
                  </label>
                )}
              </div>
            ))}
          </fieldset>
        )}
      {pending && !busy ? (
        <div className="space-y-2 text-sm">
          <p>{t('managed.workspaceUncertain')}</p>
          <p>
            {pending.workspaceId} / {pending.cwdRelative}
          </p>
          <p>{pending.agentId}</p>
          {pending.sessionId && (
            <p>
              {t('managed.workspaceSessionId')}: {pending.sessionId}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={
                busy ||
                (!pending.sessionId &&
                  (loading ||
                    !supported ||
                    (Boolean(pending.worktree) && !provider.sessionWorktrees) ||
                    (pending.approvalMode !== undefined &&
                      !supportsApprovalModeSelection)))
              }
              onClick={() => void createOrRead()}
            >
              {pending.sessionId
                ? t('managed.workspaceRetryRead')
                : t('managed.retry')}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                const initial = pending.input;
                void updatePending(undefined);
                acceptedCommit.current = undefined;
                if (initial.length) {
                  editor.current?.setText(managedInputText(initial));
                  restoreManagedAttachments(editor.current, initial);
                }
                onAbandoned?.();
              }}
            >
              {t('managed.workspaceAbandon')}
            </Button>
          </div>
          <p className="text-muted-foreground">
            {t(
              pending.input.length > 0
                ? 'managed.workspaceAbandonInputWarning'
                : 'managed.workspaceAbandonWarning',
            )}
          </p>
        </div>
      ) : !directInput && interactive ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createOrRead();
          }}
        >
          {displayedApprovalMode && (
            <>
              <label htmlFor="managed-approval-select">
                {t('status.mode')}
              </label>
              <Select
                value={displayedApprovalMode}
                disabled={
                  busy ||
                  workspaceCreating ||
                  optionsLoading ||
                  !currentOptions ||
                  currentOptions.availableApprovalModes.length <= 1
                }
                onValueChange={(value) => {
                  if (
                    isManagedInitialApprovalMode(value) &&
                    currentOptions?.availableApprovalModes.includes(value)
                  )
                    setSessionOptions({
                      ...currentOptions,
                      approvalMode: value,
                    });
                }}
              >
                <SelectTrigger id="managed-approval-select" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {currentOptions?.availableApprovalModes.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {t(`mode.label.${mode}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
          {modelPresets.length > 0 && (
            <>
              <label className="block text-sm" htmlFor="managed-model-select">
                {t('managed.modelPreset')}
              </label>
              <Select
                value={selectedModel}
                onValueChange={setSelectedModel}
                disabled={busy}
              >
                <SelectTrigger id="managed-model-select" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {availableModels.map((item) => (
                    <SelectItem
                      key={item.modelId ?? item.agentId}
                      value={item.modelId ?? item.agentId}
                    >
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('managed.modelPinned')}
              </p>
            </>
          )}
          <label className="block text-sm" htmlFor="managed-workspace-select">
            {t('managed.workspaceLabel')}
          </label>
          <Select
            value={selected}
            onValueChange={(id) => choose(id)}
            disabled={
              !supported || loading || busy || workspaceSelectionBlocked
            }
          >
            <SelectTrigger id="managed-workspace-select" className="w-full">
              <SelectValue placeholder={t('managed.workspaceChoose')} />
            </SelectTrigger>
            <SelectContent>
              {items.map((item) => (
                <SelectItem
                  key={item.workspaceId}
                  value={item.workspaceId}
                  disabled={!item.canCreateSession}
                >
                  {item.displayName} ({item.workspaceId})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {registrationAvailable && binding.registration && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setRegistrationOpen(true)}
            >
              {t('managed.remoteWorkspaceAdd')}
            </Button>
          )}
          {workspaceCreationSupported && (
            <Button
              type="button"
              variant="outline"
              disabled={loading || busy || workspaceCreating}
              onClick={() => setWorkspaceDialogOpen(true)}
            >
              {t('managed.newWorkspaceTitle')}
            </Button>
          )}
          {nextCursor && (
            <Button
              type="button"
              variant="ghost"
              disabled={loading}
              onClick={() => void loadMore()}
            >
              {t('managed.more')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            onClick={() => setRevision((n) => n + 1)}
          >
            {t('managed.refresh')}
          </Button>
          <label className="block text-sm" htmlFor="managed-workspace-cwd">
            {t('managed.workspaceDirectory')}
          </label>
          <Input
            id="managed-workspace-cwd"
            value={cwdRelative}
            onChange={(event) => {
              cwdEdited.current = true;
              setCwdRelative(event.target.value);
              setPathError(undefined);
            }}
            aria-invalid={Boolean(pathError)}
            aria-describedby={
              pathError ? 'managed-workspace-path-error' : undefined
            }
            disabled={!supported || busy}
          />
          {pathError && (
            <p
              id="managed-workspace-path-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {pathError}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {t('managed.workspaceSharedFiles')}
          </p>
          <Button
            type="submit"
            disabled={
              !supported ||
              loading ||
              workspaceSelectionBlocked ||
              Boolean(switchTo) ||
              !approvalReady ||
              !worktreeReady ||
              busy ||
              !selectedPreset ||
              !items.some(
                (item) =>
                  item.workspaceId === selected && item.canCreateSession,
              )
            }
          >
            {t('managed.workspaceCreate')}
          </Button>
        </form>
      ) : null}
      {directInput && (
        <div className={shellStyles.chatPane} data-managed-standard-chat>
          <div className={shellStyles.content}>
            {(() => {
              const welcomeProps = {
                version: '',
                cwd: cwdRelative,
                currentModel: composerFooterModel,
                currentMode: displayedApprovalMode ?? '',
              };
              return (
                <>
                  {renderWelcomeHeader ? (
                    renderWelcomeHeader(welcomeProps)
                  ) : (
                    <WelcomeHeader {...welcomeProps} />
                  )}
                  {renderWelcomeFooter?.(welcomeProps)}
                </>
              );
            })()}
          </div>
          <div className={shellStyles.footer}>
            {fileReferences.error && <p role="alert">{fileReferences.error}</p>}
            <ChatEditor
              ref={editor}
              commands={skills.commands}
              composerScopeKey={
                handoff
                  ? `managed:${provider.storageKey}:new:handoff:${handoff.sourceSessionId}`
                  : `managed:${provider.storageKey}:new`
              }
              disableLegacyHistoryFallback
              shellModeEnabled={false}
              workspaceFeaturesEnabled={false}
              skills={skills.skills}
              onSkillsOpenChange={
                skills.supported ? skills.onOpenChange : undefined
              }
              skillsLoading={skills.loading}
              skillsLoadError={skills.error}
              skillsLoaded={skills.loaded}
              fileReferenceActions={fileReferences.actions}
              fileUploadTarget={fileReferences.uploadTarget}
              persistFileReferences
              existingFolderWorkspaceSupported={
                registrationAvailable && Boolean(binding.registration)
              }
              onOpenExistingWorkspace={() => {
                if (!busy && !encoding.current && !pendingRef.current)
                  setRegistrationOpen(true);
              }}
              attachmentsEnabled={currentOptions?.inputAttachments === true}
              visibleToolbarActions={
                interactive
                  ? [
                      ...(currentOptions?.inputAttachments ||
                      fileReferences.actions ||
                      skills.supported ||
                      currentOptions?.planModeSupported
                        ? ['addMenu' as const]
                        : []),
                      ...(currentOptions?.planModeSupported
                        ? ['plan' as const]
                        : []),
                      ...(displayedApprovalMode
                        ? ['approvalMode' as const]
                        : []),
                      'model',
                      'workspace',
                    ]
                  : []
              }
              showChatWidthToggle={false}
              contextChipPlacement="below"
              gitContextControl={worktreeControl}
              currentModel={composerFooterModel}
              modelControlsDisabled={
                busy || workspaceCreating || Boolean(pending)
              }
              currentMode={displayedApprovalMode ?? ''}
              planMode={
                pending?.planMode ??
                (currentOptions?.planModeSupported === true && planMode)
              }
              onTogglePlan={
                currentOptions?.planModeSupported
                  ? () => {
                      if (
                        !busy &&
                        !encoding.current &&
                        !pendingRef.current &&
                        !workspaceCreating &&
                        !optionsLoading
                      )
                        setPlanMode((value) => !value);
                    }
                  : undefined
              }
              availableModes={
                pending?.approvalMode
                  ? [pending.approvalMode]
                  : currentOptions?.availableApprovalModes
              }
              modeControlsDisabled={
                busy ||
                workspaceCreating ||
                Boolean(pending) ||
                optionsLoading ||
                !currentOptions ||
                (currentOptions.availableApprovalModes.length <= 1 &&
                  !currentOptions.planModeSupported)
              }
              onSelectMode={(value) => {
                if (
                  !busy &&
                  !encoding.current &&
                  !workspaceCreating &&
                  !pendingRef.current &&
                  !optionsLoading &&
                  isManagedInitialApprovalMode(value) &&
                  currentOptions?.availableApprovalModes.includes(value)
                ) {
                  setSessionOptions({
                    ...currentOptions,
                    approvalMode: value,
                  });
                }
              }}
              availableModels={availableModels.map((item) => ({
                id: item.modelId ?? item.agentId,
                label: item.label,
              }))}
              onSelectModel={(id) => {
                if (!busy && !encoding.current && !pendingRef.current)
                  setSelectedModel(id);
              }}
              workspaces={items.map((item) => ({
                id: item.workspaceId,
                cwd: item.workspaceId,
                label: `${item.displayName} · ${t('managed.managedMode')}`,
                primary: false,
                trusted: supported && item.canCreateSession,
              }))}
              selectedWorkspaceCwd={pending?.workspaceId ?? selected}
              workspaceSelectorAlwaysVisible
              workspaceMenuItems={
                <>
                  {onSelectDaemonWorkspace &&
                    daemonWorkspaces?.map((item) => (
                      <DropdownMenuItem
                        key={item.id}
                        disabled={!item.trusted || Boolean(pendingWorkspace)}
                        title={item.cwd}
                        onSelect={() => {
                          if (
                            interactive &&
                            !creationOnly &&
                            !loading &&
                            !workspaceSelectionBlocked &&
                            !busy &&
                            !workspaceCreatingRef.current &&
                            !pendingRef.current &&
                            !pendingWorkspaceRef.current &&
                            !encoding.current &&
                            item.trusted
                          )
                            onSelectDaemonWorkspace(item);
                        }}
                      >
                        {item.label}
                        {item.hostOrigin &&
                          item.hostOrigin !== window.location.origin && (
                            <span className="ml-auto flex items-center gap-1.5 text-muted-foreground">
                              <HostLabel origin={item.hostOrigin} />
                            </span>
                          )}
                      </DropdownMenuItem>
                    ))}
                  {onSelectDaemonWorkspace &&
                    Boolean(daemonWorkspaces?.length) && (
                      <DropdownMenuSeparator />
                    )}
                  <DropdownMenuItem
                    disabled={
                      !supported ||
                      !items.some(
                        (item) =>
                          item.workspaceId === selected &&
                          item.canCreateSession,
                      )
                    }
                    onSelect={() => setCwdDraft(cwdRelative)}
                  >
                    {t('managed.workspaceWorkingDirectory')}
                  </DropdownMenuItem>
                  {canImportLocalDirectory && binding.directories && (
                    <DropdownMenuItem
                      disabled={Boolean(pendingWorkspace)}
                      onSelect={() => void browseDirectories()}
                    >
                      {t('managed.workspaceChooseDirectory')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    onSelect={() => setRevision((value) => value + 1)}
                  >
                    {t('managed.refresh')}
                  </DropdownMenuItem>
                  {nextCursor && (
                    <DropdownMenuItem onSelect={() => void loadMore()}>
                      {t('managed.more')}
                    </DropdownMenuItem>
                  )}
                </>
              }
              scratchWorkspaceSupported={
                interactive && workspaceCreationSupported
              }
              onCreateScratchWorkspace={() => {
                if (!encoding.current) setWorkspaceDialogOpen(true);
              }}
              workspaceMutationBusy={
                busy || workspaceCreating || Boolean(pending)
              }
              workspaceSelectionDisabled={
                !interactive ||
                creationOnly ||
                loading ||
                workspaceSelectionBlocked ||
                busy ||
                workspaceCreating ||
                Boolean(pending)
              }
              onSelectWorkspace={(id) => {
                if (
                  id &&
                  supported &&
                  !loading &&
                  !busy &&
                  !encoding.current &&
                  !pendingRef.current
                )
                  choose(id);
              }}
              composerInput={
                pending?.input.length
                  ? { text: managedInputText(pending.input) }
                  : undefined
              }
              composerInputVersion={0}
              disabled={composerBlocked}
              dialogOpen={
                !interactive ||
                workspaceDialogOpen ||
                cwdDraft !== undefined ||
                Boolean(directoryPicker) ||
                registrationOpen ||
                worktreesOpen ||
                worktreePopoverOpen
              }
              isPreparing={composerPreparing}
              placeholderText={
                alignManagedChatWithHost
                  ? // The host override map wins per state, otherwise the
                    // ordinary composer's localized default — both halves
                    // read the same classifier App applies.
                    // 状態ごとにホストの上書きマップが優先され、無ければ通常入力欄のローカライズ済み既定文言。
                    // どちらも App が使うのと同じ状態分類関数を読む。
                    composerPlaceholders?.[
                      getComposerPlaceholderState({
                        isPreparingPrompt: creatingSession,
                        isStreaming: false,
                      })
                    ]?.trim() ||
                    t(
                      getComposerPlaceholderKey({
                        isPreparingPrompt: creatingSession,
                        isStreaming: false,
                      }),
                    )
                  : t('managed.prompt')
              }
              onSubmit={(text, images, files, commit, metadata) => {
                void createOrRead(text, commit, images, files, metadata);
                return false;
              }}
            />
            {(() => {
              const Footer = renderComposerFooter;
              return Footer ? (
                <Footer
                  disabled={composerBlocked}
                  // The creation screen never runs a turn: only the creation
                  // request itself is running work, not the restore window
                  // (`busy`) and not the add-workspace flow.
                  // 作成画面ではターンは実行されない。実行中とみなすのは作成要求そのものだけで、
                  // 復元期間（`busy`）や Workspace 追加フローは含めない。
                  isRunning={creatingSession}
                  currentMode={displayedApprovalMode ?? ''}
                  currentModel={composerFooterModel}
                />
              ) : null;
            })()}
            {worktreeStatus}
          </div>
        </div>
      )}
    </div>
  );
  // 【補足】最終的な描画: 作成画面本体に加えて、状態に応じた各ダイアログを並べる。
  // - ManagedSessionWorktrees: Session worktree 管理画面
  // - 作業ディレクトリ編集ダイアログ（cwdDraft が undefined 以外のとき）
  // - AddWorkspaceDialog: ディレクトリを選んで Workspace を作成（directoryPicker 設定時）
  // - RemoteWorkspaceRegistration: リモート Workspace 登録
  // - 新規 Workspace 作成ダイアログ、Workspace 切替確認（AlertDialog、switchTo 設定時）
  return (
    <>
      {!creationOnly && sessionCreator}
      {provider.sessionWorktrees && selected && worktreesOpen && (
        <ManagedSessionWorktrees
          provider={provider}
          clientId={clientId}
          workspaceId={selected}
          open
          onOpenChange={setWorktreesOpen}
        />
      )}
      {interactive && !creationOnly && cwdDraft !== undefined && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setCwdDraft(undefined);
          }}
        >
          <DialogContent>
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                setCwdRelative(cwdDraft);
                cwdEdited.current = true;
                setPathError(undefined);
                setCwdDraft(undefined);
              }}
            >
              <DialogHeader>
                <DialogTitle>
                  {t('managed.workspaceWorkingDirectory')}
                </DialogTitle>
                <DialogDescription>
                  {t('managed.workspaceWorkingDirectoryDescription')}
                </DialogDescription>
              </DialogHeader>
              <label htmlFor="managed-workspace-cwd">
                {t('managed.cwd.path')}
              </label>
              <Input
                id="managed-workspace-cwd"
                value={cwdDraft}
                onChange={(event) => setCwdDraft(event.target.value)}
                required
              />
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setCwdDraft(undefined)}
                >
                  {t('common.cancel')}
                </Button>
                <Button type="submit">{t('common.save')}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {creationInteractive && directoryPicker && binding.directories && (
        <AddWorkspaceDialog
          executionMode={onOpenLocalWorkspace ? 'managed' : undefined}
          onExecutionModeChange={(mode) => {
            if (mode === 'daemon') openLocalWorkspace();
          }}
          executionModeLocked={
            busy || workspaceCreating || Boolean(pendingWorkspace)
          }
          browseDirectories
          initialPath={`${directoryPicker.root}/`}
          pathHint={t(
            directoryPicker.workspaceId
              ? 'managed.workspaceDirectoryHint'
              : 'managed.localDirectoryHint',
          )}
          pathPlaceholder="/absolute/project/path"
          displayNameEnabled
          persistenceSupported={false}
          onClose={() => {
            setDirectoryPicker(undefined);
            if (pendingWorkspaceRef.current) setWorkspaceDialogOpen(true);
            else onWorkspaceCreationOpenChange?.(false);
          }}
          onSuggest={suggestDirectories}
          onAdd={async (path, _persist, displayName) => {
            const root = directoryPicker.root;
            const clean = path.replace(/\/+$/, '') || '/';
            if (
              directoryPicker.workspaceId &&
              clean !== root &&
              !clean.startsWith(`${root}/`)
            )
              throw new Error(t('managed.workspaceDirectoryScope'));
            await createWorkspace({
              displayName:
                displayName ||
                workspaceName ||
                clean.split('/').pop() ||
                'Workspace',
              ...(directoryPicker.workspaceId
                ? {
                    sourceWorkspaceId: directoryPicker.workspaceId,
                    cwdRelative: clean.slice(root.length + 1) || '.',
                  }
                : { localPath: clean }),
            });
          }}
        />
      )}
      {interactive && binding.registration && (
        <RemoteWorkspaceRegistration
          key={provider.storageKey}
          provider={provider}
          clientId={clientId}
          open={registrationOpen}
          onOpenChange={setRegistrationOpen}
          onAvailable={setRegistrationAvailable}
          onRegistered={(workspace) => {
            setItems((current) => [
              ...current.filter(
                (item) => item.workspaceId !== workspace.workspaceId,
              ),
              workspace,
            ]);
            setSelected(workspace.workspaceId);
            setCwdRelative(workspace.defaultCwdRelative ?? '.');
            cwdEdited.current = false;
            setError(undefined);
            setPathError(undefined);
            onSelectWorkspace?.(workspace.workspaceId);
            onWorkspaceCreated?.(workspace.workspaceId);
          }}
        />
      )}
      <Dialog
        open={creationInteractive && workspaceDialogOpen}
        onOpenChange={(open) => {
          setWorkspaceDialogOpen(open);
          if (!open) onWorkspaceCreationOpenChange?.(false);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            if (directoryPicker) event.preventDefault();
          }}
        >
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void createWorkspace();
            }}
          >
            <DialogHeader>
              <DialogTitle>{t('managed.newWorkspaceTitle')}</DialogTitle>
              <DialogDescription>
                {t('managed.newWorkspaceDescription')}
              </DialogDescription>
            </DialogHeader>
            {onOpenLocalWorkspace && (
              <WorkspaceExecutionSelect
                value="managed"
                onValueChange={(mode) => {
                  if (mode === 'daemon') openLocalWorkspace();
                }}
                disabled={
                  busy || workspaceCreating || Boolean(pendingWorkspace)
                }
              />
            )}
            {(canSelectDirectory || canImportLocalDirectory) &&
              binding.directories &&
              !pendingWorkspace && (
                <div className="space-y-2">
                  {!canImportLocalDirectory && (
                    <>
                      <label id="managed-directory-root-label">
                        {t('managed.workspaceDirectoryRoot')}
                      </label>
                      <Select
                        value={
                          directorySource ||
                          items.find((item) => item.canSelectDirectory)
                            ?.workspaceId ||
                          ''
                        }
                        onValueChange={setDirectorySource}
                      >
                        <SelectTrigger aria-labelledby="managed-directory-root-label">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {items
                            .filter((item) => item.canSelectDirectory)
                            .map((item) => (
                              <SelectItem
                                key={item.workspaceId}
                                value={item.workspaceId}
                              >
                                {item.displayName}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                    </>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={
                      workspaceCreating ||
                      (!canImportLocalDirectory &&
                        !items.some((item) => item.canSelectDirectory))
                    }
                    onClick={() => void browseDirectories()}
                  >
                    {t('managed.workspaceChooseDirectory')}
                  </Button>
                </div>
              )}
            {(pendingWorkspace?.sourceWorkspaceId ||
              pendingWorkspace?.localPath) && (
              <p className="text-sm">
                {t('managed.workspaceDirectory')}:{' '}
                {pendingWorkspace.localPath ?? pendingWorkspace.cwdRelative}
              </p>
            )}
            <div className="space-y-2">
              <label htmlFor="managed-new-workspace-name">
                {t('managed.newWorkspaceName')}
              </label>
              <Input
                id="managed-new-workspace-name"
                value={workspaceName}
                disabled={workspaceCreating || Boolean(pendingWorkspace)}
                maxLength={128}
                autoComplete="off"
                onChange={(event) => {
                  setWorkspaceName(event.target.value);
                  setWorkspaceError(undefined);
                }}
              />
              {pendingWorkspace && !workspaceCreating && (
                <p className="text-sm text-muted-foreground">
                  {t('managed.newWorkspaceUncertain')}
                </p>
              )}
              {workspaceCreating && (
                <p role="status">{t('managed.newWorkspaceCreating')}</p>
              )}
              {workspaceError && (
                <p role="alert" className="text-sm text-destructive">
                  {workspaceError}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setWorkspaceDialogOpen(false);
                  onWorkspaceCreationOpenChange?.(false);
                }}
              >
                {t('managed.newWorkspaceClose')}
              </Button>
              {pendingWorkspace && !workspaceCreating && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    try {
                      sessionStorage.removeItem(workspacePendingKey);
                      pendingWorkspaceRef.current = undefined;
                      setPendingWorkspace(undefined);
                      setWorkspaceError(undefined);
                    } catch {
                      setWorkspaceError(
                        t('managed.workspaceStorageUnavailable'),
                      );
                    }
                  }}
                >
                  {t('managed.workspaceAbandon')}
                </Button>
              )}
              <Button
                type="submit"
                disabled={
                  loading ||
                  !workspaceCreationSupported ||
                  workspaceCreating ||
                  busy ||
                  Boolean(pending) ||
                  (!pendingWorkspace &&
                    (!canCreateWorkspace ||
                      !validWorkspaceName(workspaceName.trim())))
                }
              >
                {pendingWorkspace
                  ? t('managed.retry')
                  : t('managed.newWorkspaceCreate')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={interactive && Boolean(switchTo)}
        onOpenChange={(open) => {
          if (!open) {
            setSwitchTo(undefined);
            onSelectWorkspace?.(selectedRef.current);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('managed.workspaceSwitchTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('managed.workspaceSwitchDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('managed.workspaceKeep')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (switchTo) selectWorkspace(switchTo);
                setSwitchTo(undefined);
              }}
            >
              {t('managed.workspaceSwitch')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
