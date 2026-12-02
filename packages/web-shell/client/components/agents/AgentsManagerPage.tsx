import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftIcon,
  BotIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  DAEMON_APPROVAL_MODES,
  useAgents,
  useWorkspace,
  type DaemonWorkspaceAgentDetail,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  canModifyAgent,
  filterAgents,
  isOverridden,
  preserveAgentSelection,
  scopeForLevel,
  type AgentSelection,
  type AgentLevelFilter,
} from './agents-manager-logic';
import { isAgentCollaborationEnabledForWorkspace } from '../../utils/workspace';
import { AgentCreatePage } from './AgentCreatePage';
import { LazyAgentsRoute } from '../workspace-agents/lazy-agents-route';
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
import { Badge } from '../ui/badge';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../ui/breadcrumb';
import { Button } from '../ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '../ui/empty';
import { Input } from '../ui/input';
import { ManagementNotice } from '../ui/management-notice';
import { Spinner } from '../ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import type { EmbeddedManagerPage } from '../plugins/manager-page';
import styles from './AgentsManagerPage.module.css';

// 【補足】このファイルの役割: サブエージェント定義（.qwen/agents 等の Markdown ファイル）を一覧・閲覧・作成・
// 編集・削除する管理画面。1 つのコンポーネントが状態に応じて次の画面を切り替えて描画する:
//   ランタイム（共有スレッド）画面 → 作成画面 → 編集画面 → 詳細画面 → 詳細読み込み中 → 詳細エラー → 一覧画面
// （上から順に早期 return で判定する。Java のような画面ごとのクラス分割ではなく条件分岐で出し分けている）。
// 主な呼び出し元: client/App.tsx（単独ページ）、plugins/PluginManagerPage.tsx（プラグイン画面の Agents タブに
// embedded で埋め込み）。データ取得はデーモン SDK の useAgents() フック（HTTP 経由でデーモンの
// /workspace/agents ルートを呼ぶ）、判定ロジックは agents-manager-logic.ts、作成/編集フォームは AgentCreatePage.tsx。

// 【補足】props の説明:
//   - initialAgentView: ランタイム画面（LazyAgentsRoute）を開いたときの初期ビュー
//   - onClose: 単独表示時の「戻る」ボタン
//   - embedded: プラグイン画面に埋め込まれている場合のナビゲーション連携（plugins/manager-page.ts）
//   - initialCreateScope: 指定されていれば作成画面から開始する（'workspace' = プロジェクト、'global' = ユーザー）
//   - workspaceCwd: 対象ワークスペースのパス（エージェント協調機能の有効判定に使う）
interface AgentsManagerPageProps {
  initialAgentView?: 'agents' | 'squads' | 'runtime' | 'new-agent';
  onClose: () => void;
  embedded?: EmbeddedManagerPage;
  initialCreateScope?: 'workspace' | 'global' | null;
  workspaceCwd?: string;
  /** Puts `@name ` into the chat composer, from an agent card. （エージェントカードから、チャット入力欄に `@name ` を差し込む。） */
  onMentionAgent?: (name: string) => void;
}

// 【補足】エージェントの level を i18n の表示名に変換する。未知の値はそのまま表示する。
// 引数 t の型 ReturnType<typeof useI18n>['t'] は「useI18n() の戻り値の t プロパティの型」を取り出す型演算。
function levelLabel(level: string, t: ReturnType<typeof useI18n>['t']): string {
  if (level === 'project') return t('agent.level.project');
  if (level === 'user') return t('agent.level.user');
  if (level === 'builtin') return t('agent.level.builtin');
  if (level === 'extension') return t('agent.level.extension');
  return level;
}

// 【補足】承認モード（ツール実行時に確認を求めるかどうかのモード）の表示名を返す。
// 'inherit'（親から継承）/'bubble'（承認要求を親に伝播させる【推測】）はサブエージェント固有の値なので agent.approval.* の訳を使い、
// デーモン共通の承認モード（DAEMON_APPROVAL_MODES）なら mode.listLabel.* の訳を使う。未設定は '—'。
function approvalModeLabel(
  mode: string | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (!mode) return '—';
  if (mode === 'inherit' || mode === 'bubble') {
    return t(`agent.approval.${mode}`);
  }
  if (DAEMON_APPROVAL_MODES.some((value) => value === mode)) {
    return t(`mode.listLabel.${mode}`);
  }
  return mode;
}

// 【補足】詳細画面の「ラベル＋値」1 項目を表示する小さな表示用コンポーネント。
function DetailField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-sm font-medium">{label}</div>
      <div className="break-words text-sm text-muted-foreground">{value}</div>
    </div>
  );
}

// 【補足】mcpServers / hooks などのオブジェクトを 2 スペースインデントの JSON 文字列にする（未設定なら '—'）。
function jsonText(value: Record<string, unknown> | undefined): string {
  return value ? JSON.stringify(value, null, 2) : '—';
}

// 【補足】システムプロンプトを読みやすく表示するため、段落内の「単独の改行」を空白に置き換える（ソフトラップの解除）。
// 1. まず CRLF / CR を LF に正規化する。
// 2. 前後が改行でない単独の \n のうち、次の行が Markdown の構造（見出し #、箇条書き -*+、番号付きリスト、
//    コードフェンス ```、引用 >、**太字ラベル**:）で始まらないものだけを ' ' に置き換える。
//    (?<!...) は否定後読み、(?!...) は否定先読み。空行（段落区切り）や構造的な改行は保持される。
function unwrapPlainText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(
      /(?<!\n)\n(?!\n|[ \t]*(?:#{1,6}\s|[-*+]\s|\d+\.\s|```|>\s|\*\*[^*\n]+\*\*:))/g,
      ' ',
    );
}

// 【補足】管理画面コンポーネント本体。
export function AgentsManagerPage({
  initialAgentView,
  onClose,
  embedded,
  initialCreateScope,
  workspaceCwd,
  onMentionAgent,
}: AgentsManagerPageProps) {
  const { t } = useI18n();
  const {
    agents,
    loading,
    error: agentsError,
    reload,
    getAgent,
    deleteAgent,
  } = useAgents({ autoLoad: true });
  // 【補足】useAgents はデーモンのエージェント一覧を自動取得し、再読込・詳細取得・削除の関数を返すフック。

  // 【補足】画面の状態（React の useState）:
  //   query / levelFilter: 一覧の絞り込み条件、selection: 選択中エージェント（name + level）、
  //   detail: 選択中エージェントの詳細（システムプロンプト等を含む）、busy: 削除処理中フラグ、
  //   deleteOpen / createOpen / editOpen: 削除確認ダイアログ・作成画面・編集画面の表示フラグ。
  //   createOpen は useState に関数を渡す遅延初期化で、initialCreateScope があれば作成画面から開始する。
  const [query, setQuery] = useState('');
  const [levelFilter, setLevelFilter] = useState<AgentLevelFilter>('all');
  const [selection, setSelection] = useState<AgentSelection | null>(null);
  const [detail, setDetail] = useState<DaemonWorkspaceAgentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(() =>
    Boolean(initialCreateScope),
  );
  const [editOpen, setEditOpen] = useState(false);
  // The roster and runtimes (agents that answer @-mentions in chat) exist only
  // when the daemon mounts its routes, i.e. `experimental.agentCollaboration`
  // is on for this workspace. Read the capability rather than rendering the
  // entry and letting every call 404. Definition CRUD below is unaffected — it
  // is a different, unconditional feature.
  //
  // 日本語
  // 名簿（roster）とランタイム（チャットで @メンションに応答するエージェント）は、デーモンがそのルートを
  // マウントしている場合、つまりこのワークスペースで `experimental.agentCollaboration` が有効な場合にのみ存在する。
  // 入口を表示してすべての呼び出しを 404 にするのではなく、ケイパビリティ（capabilities）を読んで判断する。
  // 下のエージェント定義の CRUD はこの影響を受けない — 別の、常に有効な機能である。
  const workspace = useWorkspace();
  const collaborationAvailable = isAgentCollaborationEnabledForWorkspace(
    workspace.capabilities,
    workspaceCwd,
  );
  // Embedded (the Plugins page's Agents tab) it opens on the definitions it
  // manages there; the roster is one click away.
  //
  // 日本語
  // 埋め込み時（プラグイン画面の Agents タブ）は、そこで管理するエージェント定義の画面から開く。
  // 名簿はワンクリックで開ける。
  // 【補足】単独表示かつ作成指定なしかつ協調機能が使える場合のみ、最初にランタイム画面（agentsOpen）を開く。
  const [agentsOpen, setAgentsOpen] = useState(
    () => !initialCreateScope && !embedded && collaborationAvailable,
  );
  // The daemon can answer late, or be replaced by one with a different answer.
  // デーモンの応答が遅れたり、異なる応答を返す別のデーモンに置き換わったりすることがある。
  // 【補足】そのため、協調機能が後から無効と判明したらランタイム画面を閉じる。
  useEffect(() => {
    if (!collaborationAvailable) setAgentsOpen(false);
  }, [collaborationAvailable]);
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [listErrorDismissed, setListErrorDismissed] = useState(false);

  // 【補足】一覧の表示対象。useMemo で依存値（agents / query / levelFilter）が変わったときだけ再計算する。
  const filteredAgents = useMemo(
    () => filterAgents(agents, query, levelFilter),
    [agents, query, levelFilter],
  );

  const selectedAgent = useMemo(
    () => preserveAgentSelection(selection, agents),
    [agents, selection],
  );
  const selectedName = selection?.name ?? null;

  // 【補足】一覧が再取得されたら、選択中のエージェントがまだ存在するか確認し、消えていれば選択を解除する。
  useEffect(() => {
    setSelection((current) => preserveAgentSelection(current, agents));
  }, [agents]);

  // 【補足】埋め込み時、親（PluginManagerPage）に「サブページ（詳細・作成・編集・ランタイム）を表示中か」を通知する。
  // 親はサブページ表示中、自身のタブヘッダーを隠す（PluginManagerPage.tsx の `!detailOpen ?` 分岐）。
  useEffect(() => {
    embedded?.onDetailChange(
      Boolean(selectedName || createOpen || editOpen || agentsOpen),
    );
  }, [createOpen, editOpen, embedded, agentsOpen, selectedName]);

  // 【補足】選択が変わるたびにエージェント詳細をデーモンから取得する。
  // active フラグはクリーンアップ関数で false になり、選択が素早く切り替わった場合に古いリクエストの結果で
  // 状態を上書きしない（レースコンディション対策）ためのもの。scopeForLevel で level を API の scope に変換している。
  useEffect(() => {
    if (!selection) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let active = true;
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    getAgent(selection.name, scopeForLevel(selection.level))
      .then((nextDetail) => {
        if (active) setDetail(nextDetail);
      })
      .catch((e: unknown) => {
        if (active) setDetailError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selection, getAgent]);

  // 【補足】新しい一覧取得エラーが発生したら、閉じていたエラー通知を再表示する。
  useEffect(() => {
    setListErrorDismissed(false);
  }, [agentsError]);

  // 【補足】親から initialCreateScope が後から渡された場合も作成画面に切り替える。
  useEffect(() => {
    if (initialCreateScope) {
      setAgentsOpen(false);
      setCreateOpen(true);
    }
  }, [initialCreateScope]);

  // 【補足】すべてのサブページ状態をリセットして一覧画面に戻り、一覧を再取得する。
  // `void reload()` は Promise を待たずに捨てることを明示する書き方（未処理 Promise の lint 警告回避）。
  function returnToList(): void {
    setAgentsOpen(false);
    setCreateOpen(false);
    setEditOpen(false);
    setSelection(null);
    setDetail(null);
    setMutationError(null);
    void reload();
  }

  // 【補足】削除確認ダイアログで「削除」が押されたときの処理。
  // scope が決まらない（project / user 以外の）エージェントは削除できないので何もしない。
  // 成功時は選択を解除して成功通知を出し一覧を再取得、失敗時はダイアログを閉じてエラーを表示する。
  // finally で必ず busy を解除する。
  async function handleDelete(): Promise<void> {
    if (!detail || !selectedAgent) return;
    const scope = scopeForLevel(selectedAgent.level);
    if (!scope) return;
    setBusy(true);
    try {
      await deleteAgent(selectedAgent.name, scope);
      setDeleteOpen(false);
      setSelection(null);
      setDetail(null);
      setListNotice(t('agent.deleted', { name: detail.name }));
      await reload();
    } catch (e) {
      setDeleteOpen(false);
      setMutationError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const levelOptions: Array<{ value: AgentLevelFilter; label: string }> = [
    { value: 'all', label: t('skills.filter.all') },
    { value: 'project', label: t('agent.level.project') },
    { value: 'user', label: t('agent.level.user') },
    { value: 'builtin', label: t('agent.level.builtin') },
    { value: 'extension', label: t('agent.level.extension') },
  ];
  // 【補足】パンくずリストに表示するサブページ名。編集中 → 「編集」、詳細 → エージェント名、作成中 → 「作成」、
  // いずれでもなければ null（一覧画面）。
  const subpageTitle = editOpen
    ? t('agent.edit')
    : (selectedName ?? (createOpen ? t('agent.create.button') : null));

  // 【補足】単独表示時のナビゲーション（戻るボタン + パンくず）。サブページ表示中は「エージェント」が一覧へ戻るリンクになる。
  const standaloneNavigation = (
    <Breadcrumb className="sticky -top-4 z-10 -mx-5 -mt-4 border-b bg-background px-5 py-3">
      <BreadcrumbList className="text-base">
        <BreadcrumbItem>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={t('common.back')}
          >
            <ArrowLeftIcon />
          </Button>
        </BreadcrumbItem>
        <BreadcrumbItem>
          {subpageTitle ? (
            <BreadcrumbLink asChild>
              <button type="button" onClick={returnToList}>
                {t('agents.title')}
              </button>
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage>{t('agents.title')}</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {subpageTitle ? <BreadcrumbSeparator /> : null}
        {subpageTitle ? (
          <BreadcrumbItem>
            <BreadcrumbPage>{subpageTitle}</BreadcrumbPage>
          </BreadcrumbItem>
        ) : null}
      </BreadcrumbList>
    </Breadcrumb>
  );

  // 【補足】埋め込み時はサブページ表示中のみパンくずを出す（一覧画面ではプラグイン画面側のタブ UI を使うため null）。
  const navigation = embedded ? (
    subpageTitle ? (
      <Breadcrumb className="sticky -top-4 z-10 -mx-5 -mt-4 border-b bg-background px-5 py-3">
        <BreadcrumbList className="h-8 text-sm">
          {embedded.onBack ? (
            <BreadcrumbItem>
              <Button
                variant="ghost"
                size="icon"
                onClick={embedded.onBack}
                aria-label={t('common.back')}
              >
                <ArrowLeftIcon />
              </Button>
            </BreadcrumbItem>
          ) : null}
          <BreadcrumbItem>
            <BreadcrumbLink asChild>
              <button
                type="button"
                onClick={() => {
                  returnToList();
                  embedded.onDetailChange(false);
                }}
              >
                {t('agents.title')}
              </button>
            </BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbPage>{subpageTitle}</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
    ) : null
  ) : (
    standaloneNavigation
  );

  // 【補足】ランタイム（共有スレッド）画面。遅延読み込みされる LazyAgentsRoute を表示する。
  // `{...(onMentionAgent ? { onMentionAgent } : {})}` は、値があるときだけ prop を渡すためのスプレッド構文
  // （exactOptionalPropertyTypes 環境で undefined を明示的に渡さないための書き方【推測】）。
  if (agentsOpen && collaborationAvailable) {
    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <LazyAgentsRoute
          initialView={initialAgentView}
          workspaceCwd={workspaceCwd}
          {...(onMentionAgent ? { onMentionAgent } : {})}
          onOpenDefinitions={() => setAgentsOpen(false)}
        />
      </div>
    );
  }

  // ── Create view ──
  // ── 作成画面 ── 【補足】scope 未指定なら 'global'（ユーザーレベル）で作成フォームを開く。
  if (createOpen) {
    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <AgentCreatePage
          initialScope={initialCreateScope ?? 'global'}
          onCancel={returnToList}
          onCreated={(name) => {
            setCreateOpen(false);
            setListNotice(t('agent.created', { name }));
            void reload();
          }}
        />
      </div>
    );
  }

  // 【補足】編集画面。AgentCreatePage に既存の detail を渡すと編集モードになる。
  // 保存後は選択を解除して一覧に戻り、更新通知を出す。
  if (editOpen && detail) {
    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <AgentCreatePage
          agent={detail}
          onCancel={() => setEditOpen(false)}
          onCreated={(name) => {
            setEditOpen(false);
            setSelection(null);
            setDetail(null);
            setListNotice(t('agent.updated', { name }));
            void reload();
          }}
        />
      </div>
    );
  }

  // ── Detail view ──
  // ── 詳細画面 ──
  // 【補足】mutable: 編集・削除メニューを出すか。tools が未指定・空・'*' を含む場合は「すべてのツール」と表示する。
  // 詳細はタブ（概要 / システムプロンプト / ツール / MCP / フック）で表示し、削除は AlertDialog で確認する。
  // 削除処理中（busy）はダイアログを閉じられないようにしている（onOpenChange 内の早期 return）。
  if (selectedName && detail) {
    const mutable = canModifyAgent(detail);
    const toolsText =
      !detail.tools || detail.tools.length === 0 || detail.tools.includes('*')
        ? t('agent.create.tools.all')
        : detail.tools.join(', ');
    const disallowedToolsText = detail.disallowedTools?.join(', ') || '—';

    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <div className="flex w-full flex-col gap-6">
          <div className="flex items-center gap-4">
            <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-muted">
              <BotIcon />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="break-words text-xl font-semibold text-balance">
                  {detail.name}
                </h1>
                <Badge variant="outline">{levelLabel(detail.level, t)}</Badge>
                {isOverridden(detail, agents) ? (
                  <Badge variant="secondary">
                    {t('agent.overriddenBadge')}
                  </Badge>
                ) : null}
              </div>
            </div>
            {mutable ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={busy}
                    aria-label={t('agent.chooseAction', {
                      name: detail.name,
                    })}
                  >
                    {busy ? <Spinner /> : <EllipsisVerticalIcon />}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuGroup>
                    <DropdownMenuItem onSelect={() => setEditOpen(true)}>
                      <PencilIcon data-icon="inline-start" />
                      {t('agent.edit')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busy}
                      onSelect={() => setDeleteOpen(true)}
                    >
                      <Trash2Icon data-icon="inline-start" />
                      {t('agent.delete')}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>

          {mutationError ? (
            <ManagementNotice
              tone="error"
              noticeKey={mutationError}
              closeLabel={t('common.close')}
              onDismiss={() => setMutationError(null)}
            >
              {mutationError}
            </ManagementNotice>
          ) : null}

          <Tabs defaultValue="overview">
            <TabsList className="max-w-full overflow-x-auto">
              <TabsTrigger value="overview">
                {t('agent.detail.overview')}
              </TabsTrigger>
              <TabsTrigger value="prompt">
                {t('agent.detail.systemPrompt')}
              </TabsTrigger>
              <TabsTrigger value="tools">{t('agent.detail.tools')}</TabsTrigger>
              <TabsTrigger value="mcp">{t('agent.detail.mcp')}</TabsTrigger>
              <TabsTrigger value="hooks">{t('agent.detail.hooks')}</TabsTrigger>
            </TabsList>
            <TabsContent value="overview" className="pt-4">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {t('agent.descriptionLabel')}
                  </CardTitle>
                  <CardDescription>{detail.description || '—'}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-6 sm:grid-cols-2">
                  <DetailField
                    label={t('agent.filePathLabel')}
                    value={detail.filePath || '—'}
                  />
                  <DetailField
                    label={t('agent.modelLabel')}
                    value={detail.model || '—'}
                  />
                  <DetailField
                    label={t('agent.level.label')}
                    value={levelLabel(detail.level, t)}
                  />
                  <DetailField
                    label={t('agent.create.approvalMode')}
                    value={approvalModeLabel(
                      detail.approvalMode || detail.permissionMode,
                      t,
                    )}
                  />
                  <DetailField
                    label={t('agent.create.maxTurns')}
                    value={detail.maxTurns?.toString() || '—'}
                  />
                  <DetailField
                    label={t('agent.create.color')}
                    value={detail.color || '—'}
                  />
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="prompt" className="pt-4">
              <Card>
                <CardContent>
                  <div className="max-h-[60vh] w-full overflow-auto break-words whitespace-pre-line text-sm leading-6 text-muted-foreground">
                    {detail.systemPrompt
                      ? unwrapPlainText(detail.systemPrompt)
                      : '—'}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="tools" className="pt-4">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {t('agent.toolsLabel')}
                  </CardTitle>
                  <CardDescription>{toolsText}</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-6">
                  <DetailField
                    label={t('agent.create.disallowedTools')}
                    value={disallowedToolsText}
                  />
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="mcp" className="pt-4">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {t('agent.create.mcpServers')}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {jsonText(detail.mcpServers)}
                  </pre>
                </CardContent>
              </Card>
            </TabsContent>
            <TabsContent value="hooks" className="pt-4">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    {t('agent.detail.hooks')}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {jsonText(detail.hooks)}
                  </pre>
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>

          <AlertDialog
            open={deleteOpen}
            onOpenChange={(open) => {
              if (!open && busy) return;
              setDeleteOpen(open);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t('agent.delete.title', { name: detail.name })}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t('agent.delete.confirm', { name: detail.name })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy}>
                  {t('common.cancel')}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={busy}
                  onClick={(event) => {
                    event.preventDefault();
                    void handleDelete();
                  }}
                >
                  {busy ? <Spinner data-icon="inline-start" /> : null}
                  {t('agent.delete.yes')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    );
  }

  // ── Detail loading ──
  // ── 詳細の読み込み中 ──
  if (selectedName && detailLoading) {
    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <div className="flex items-center justify-center py-12">
          <Spinner className="size-6" />
        </div>
      </div>
    );
  }

  // 【補足】詳細取得に失敗した場合はエラー通知を表示し、閉じると一覧に戻る。
  if (selectedName && detailError) {
    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <ManagementNotice
          tone="error"
          noticeKey={detailError}
          closeLabel={t('common.close')}
          onDismiss={returnToList}
        >
          {detailError}
        </ManagementNotice>
      </div>
    );
  }

  // ── List view ──
  // ── 一覧画面 ──
  // 【補足】見出し・操作ボタン（共有スレッド / 再読込 / 新規作成）、エラー・成功通知、検索欄、レベル絞り込み
  // （ToggleGroup。選択解除で空文字が来るので if (value) で無視する）、エージェントカードのグリッドを表示する。
  // カードは role="button" + tabIndex でキーボード操作（Enter / Space）でも選択できるようにしている。
  // key は level と name の組（同名エージェントが複数レベルに存在し得るため）。
  return (
    <div className="flex w-full flex-col gap-6 pb-8">
      {navigation}
      <div className="flex w-full flex-col gap-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-balance">
              {t('agents.title')}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground tabular-nums">
              {t('agents.description')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground tabular-nums">
              {t('agent.count', { count: agents.length })}
            </p>
          </div>
          <div className="flex gap-2">
            {collaborationAvailable ? (
              <Button variant="outline" onClick={() => setAgentsOpen(true)}>
                {t('collab.sharedThreads')}
              </Button>
            ) : null}
            <Button
              variant="outline"
              disabled={loading}
              onClick={() => void reload()}
            >
              {loading ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCwIcon data-icon="inline-start" />
              )}
              {t('common.refresh')}
            </Button>
            <Button onClick={() => setCreateOpen(true)}>
              <PlusIcon data-icon="inline-start" />
              {t('agent.create.button')}
            </Button>
          </div>
        </div>

        {agentsError && !listErrorDismissed ? (
          <ManagementNotice
            tone="error"
            noticeKey={agentsError.message}
            closeLabel={t('common.close')}
            onDismiss={() => setListErrorDismissed(true)}
          >
            {agentsError.message}
          </ManagementNotice>
        ) : null}

        {listNotice ? (
          <ManagementNotice
            tone="success"
            noticeKey={listNotice}
            closeLabel={t('common.close')}
            onDismiss={() => setListNotice(null)}
          >
            {listNotice}
          </ManagementNotice>
        ) : null}

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            name="agent-search"
            aria-label={t('common.search')}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('common.search')}
            className="pl-9"
          />
        </div>

        <ToggleGroup
          type="single"
          value={levelFilter}
          onValueChange={(value) => {
            if (value) setLevelFilter(value as AgentLevelFilter);
          }}
          variant="outline"
          size="sm"
          aria-label={t('agent.level.filter')}
        >
          {levelOptions.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value}>
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {filteredAgents.length ? (
          <div
            className={styles.agentGrid}
            data-column-count={Math.min(filteredAgents.length, 4)}
          >
            {filteredAgents.map((agent) => (
              <Card
                key={`${agent.level}:${agent.name}`}
                size="sm"
                role="button"
                tabIndex={0}
                aria-label={agent.name}
                className="cursor-pointer transition-colors hover:bg-accent/30 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                onClick={() => {
                  setListNotice(null);
                  setMutationError(null);
                  setSelection({ name: agent.name, level: agent.level });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    setListNotice(null);
                    setMutationError(null);
                    setSelection({ name: agent.name, level: agent.level });
                  }
                }}
              >
                <CardHeader className="block">
                  <div className="flex items-start gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                      <BotIcon className="size-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-start justify-between gap-2">
                        <CardTitle className="min-w-0 flex-1 truncate">
                          {agent.name}
                        </CardTitle>
                        <div className="flex shrink-0 gap-1">
                          <Badge variant="outline" className="text-[10px]">
                            {levelLabel(agent.level, t)}
                          </Badge>
                          {isOverridden(agent, agents) ? (
                            <Badge variant="secondary" className="text-[10px]">
                              {t('agent.overriddenBadge')}
                            </Badge>
                          ) : null}
                        </div>
                      </div>
                      <CardDescription className="mt-1 min-w-0 text-xs">
                        <TooltipProvider delayDuration={300}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="block truncate">
                                {agent.description || '—'}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {agent.description || '—'}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      </CardDescription>
                    </div>
                  </div>
                </CardHeader>
              </Card>
            ))}
          </div>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {query || levelFilter !== 'all' ? <SearchIcon /> : <BotIcon />}
              </EmptyMedia>
              <EmptyTitle>
                {query || levelFilter !== 'all'
                  ? t('agent.noMatches')
                  : t('agent.empty')}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    </div>
  );
}
