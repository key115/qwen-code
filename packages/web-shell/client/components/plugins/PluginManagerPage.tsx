// 【補足】このファイルの役割: Web Shell の「プラグイン」画面（拡張機能 / MCP / スキル / エージェントの 4 タブ）を
// 1 つのページにまとめるコンテナコンポーネント。
// - client/App.tsx から <PluginManagerPage> として描画される（サイドバー等から開くプラグイン管理画面）。
// - 各タブの中身は ExtensionsManagerPage / McpManagerPage / SkillsManagerPage / AgentsManagerPage
//   （管理モードでは ManagedExtensionsManagerPage / ManagedMcpManagerPage）に委譲し、
//   このファイルはタブ切り替え・ワークスペース（cwd）選択・ヘッダー表示制御だけを担う。
// - 子ページとは manager-page.ts の EmbeddedManagerPage インターフェース（コールバック集合）で連携する。
import { useCallback, useEffect, useMemo, useState, type Ref } from 'react';
import { ArrowLeftIcon } from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { AgentsManagerPage } from '../agents/AgentsManagerPage';
import { ExtensionsManagerPage } from '../extensions/ExtensionsManagerPage';
import {
  ManagedExtensionsManagerPage,
  type ManagedExtensionsManagerPageProps,
} from '../managed/ManagedExtensionsManagerPage';
import { McpManagerPage } from '../mcp/McpManagerPage';
import {
  ManagedMcpManagerPage,
  type ManagedMcpManagerPageProps,
} from '../managed/ManagedMcpManagerPage';
import { SkillsManagerPage } from '../skills/SkillsManagerPage';
import { Button } from '../ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { useI18n } from '../../i18n';
import { workspaceLabel } from '../../utils/workspace';
import type { EmbeddedManagerPage } from './manager-page';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// これ以外の値を代入するとコンパイルエラーになる。
type PluginTab = 'extensions' | 'mcp' | 'skills' | 'agents';

// 【補足】props の主な意味:
// - initialTab / initialWorkspaceCwd: 最初に開くタブと対象ワークスペース。
// - navigationRequest: 親が「同じページを別のタブ/ワークスペースで開き直したい」ときに増やす番号。
//   値が変わると下の useEffect が状態をリセットする（同じ値のままでは再ナビゲーションされない）。
// - skillsWorkspaceCwd / onSkillsWorkspaceChange: スキルタブで選んだワークスペースを親と共有するためのもの。
// - managedSkills / managedExtensions / managedMcp: 管理（managed）モード用の設定。指定時は通常ページの代わりに
//   Managed* 系のページを表示する。Omit<T, 'onClose'> は T から onClose プロパティを除いた型。
interface PluginManagerPageProps {
  onClose: () => void;
  onUseSkill: (name: string) => void;
  showBackButton?: boolean;
  initialFocusRef?: Ref<HTMLButtonElement>;
  initialTab?: PluginTab;
  initialWorkspaceCwd?: string;
  navigationRequest?: number;
  skillsWorkspaceCwd?: string;
  onSkillsWorkspaceChange?: (cwd: string) => void;
  managedSkills?: boolean;
  managedExtensions?: Omit<ManagedExtensionsManagerPageProps, 'onClose'>;
  managedMcp?: ManagedMcpManagerPageProps;
}

export function PluginManagerPage({
  onClose,
  onUseSkill,
  showBackButton = false,
  initialFocusRef,
  initialTab = 'extensions',
  initialWorkspaceCwd,
  navigationRequest,
  skillsWorkspaceCwd,
  onSkillsWorkspaceChange,
  managedSkills = false,
  managedExtensions,
  managedMcp,
}: PluginManagerPageProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  // 【補足】選択肢に出すワークスペース一覧。デーモンの capabilities が返す一覧から
  // kind === 'live'（実行中セッション用の一時ワークスペース）を除く。一覧が空なら
  // 現在の workspaceCwd 1 件だけを「primary・信頼済み」として扱うフォールバックを作る。
  const workspaces = useMemo(() => {
    const listed = (workspace.capabilities?.workspaces ?? []).filter(
      (entry) => entry.kind !== 'live',
    );
    if (listed.length > 0) return listed;
    return workspace.workspaceCwd
      ? [
          {
            id: 'primary',
            cwd: workspace.workspaceCwd,
            primary: true,
            trusted: true,
          },
        ]
      : [];
  }, [workspace.capabilities?.workspaces, workspace.workspaceCwd]);
  // 【補足】既定のワークスペースの決定順: (1) 現在の cwd が信頼済みならそれ → (2) 信頼済みの primary →
  // (3) 最初の信頼済み。`?.cwd ?? ...` は「見つからなければ（undefined なら）次の候補」という連鎖。
  // 信頼されていないワークスペースは設定を読み書きさせないため既定にしない。
  const defaultWorkspaceCwd =
    workspaces.find(
      (entry) => entry.cwd === workspace.workspaceCwd && entry.trusted,
    )?.cwd ??
    workspaces.find((entry) => entry.primary && entry.trusted)?.cwd ??
    workspaces.find((entry) => entry.trusted)?.cwd;
  // 【補足】デーモンが 'workspace_skills_config_runtime' 機能を持つ場合のみ、スキルをワークスペース単位で
  // 切り替えられる。持たない旧デーモンではスキルタブは常に現在の workspaceCwd を使う（skillsWorkspace 参照）。
  const splitSkillsRuntimeAvailable =
    workspace.capabilities?.features?.includes(
      'workspace_skills_config_runtime',
    ) === true;
  const [selectedWorkspaceCwd, setSelectedWorkspaceCwd] = useState(
    () => initialWorkspaceCwd ?? skillsWorkspaceCwd ?? defaultWorkspaceCwd,
  );
  const [activeTab, setActiveTab] = useState<PluginTab>(initialTab);
  // 【補足】detailOpen: 子ページが詳細画面（サブページ）を表示中か。true の間はこのページのタブヘッダーを隠す。
  // pageRevision: 子ページの React key に埋め込む番号。増やすと子ページが再マウントされ、
  // 一覧（ルート）状態に戻る（「状態を捨てて作り直す」ための React の定石）。
  const [detailOpen, setDetailOpen] = useState(false);
  const [pageRevision, setPageRevision] = useState(0);
  const skillsWorkspace = splitSkillsRuntimeAvailable
    ? selectedWorkspaceCwd
    : workspace.workspaceCwd;

  // 【補足】親から新しいナビゲーション要求（navigationRequest の変化）が来たら、
  // 指定タブ・ワークスペースに切り替えて詳細画面を閉じ、子ページを再マウントする。
  useEffect(() => {
    if (navigationRequest === undefined) return;
    setActiveTab(initialTab);
    if (initialWorkspaceCwd !== undefined) {
      setSelectedWorkspaceCwd(initialWorkspaceCwd);
    }
    setDetailOpen(false);
    setPageRevision((revision) => revision + 1);
  }, [initialTab, initialWorkspaceCwd, navigationRequest]);

  // 【補足】選択中のワークスペースが一覧から消えた・信頼されなくなった場合は既定値に戻す安全策。
  useEffect(() => {
    if (
      selectedWorkspaceCwd &&
      workspaces.some(
        (entry) => entry.cwd === selectedWorkspaceCwd && entry.trusted,
      )
    ) {
      return;
    }
    setSelectedWorkspaceCwd(defaultWorkspaceCwd);
  }, [defaultWorkspaceCwd, selectedWorkspaceCwd, workspaces]);

  // 【補足】スキルタブ表示中は、対象ワークスペースを親（App.tsx）へ通知する。
  // `?.(...)` はコールバックが未指定（undefined）なら呼ばないオプショナル呼び出し。
  useEffect(() => {
    if (activeTab === 'skills' && skillsWorkspace)
      onSkillsWorkspaceChange?.(skillsWorkspace);
  }, [activeTab, onSkillsWorkspaceChange, skillsWorkspace]);

  const resetToRoot = useCallback(() => {
    setDetailOpen(false);
    setPageRevision((revision) => revision + 1);
  }, []);
  // 【補足】子ページへ渡す連携用コールバック集合（manager-page.ts 参照）。
  // useMemo で同一参照を保ち、子ページの不要な再描画・effect 再実行を防ぐ。
  // onBack は「戻る」ボタンを出す設定のときだけ渡す。
  const embedded = useMemo<EmbeddedManagerPage>(
    () => ({
      onRoot: resetToRoot,
      onDetailChange: setDetailOpen,
      onBack: showBackButton ? onClose : undefined,
    }),
    [onClose, resetToRoot, showBackButton],
  );

  const handleTabChange = (value: string) => {
    const nextTab = value as PluginTab;
    setActiveTab(nextTab);
    setDetailOpen(false);
    setPageRevision((revision) => revision + 1);
  };

  // 【補足】ワークスペース選択ドロップダウンを生成する関数。表示するのは
  // 「非管理モードの拡張機能/MCP タブ」または「ワークスペース別スキル対応時のスキルタブ」で、
  // かつワークスペースが 2 件以上あるときだけ。ヘッダー用（操作可）と子ページ内用（disabled=true の表示専用）
  // の 2 箇所で呼ばれる。信頼されていないワークスペースは選択不可にする。
  const workspaceSelect = (disabled: boolean) =>
    ((activeTab === 'extensions' && !managedExtensions) ||
      (activeTab === 'mcp' && !managedMcp) ||
      (activeTab === 'skills' && splitSkillsRuntimeAvailable)) &&
    workspaces.length > 1 ? (
      <Select
        value={selectedWorkspaceCwd}
        disabled={disabled}
        onValueChange={(cwd) => {
          setSelectedWorkspaceCwd(cwd);
          setDetailOpen(false);
          setPageRevision((revision) => revision + 1);
        }}
      >
        <SelectTrigger
          className="h-8 w-48"
          aria-label={t('sidebar.workspaceSelectLabel')}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {workspaces.map((entry) => (
            <SelectItem
              key={entry.id}
              value={entry.cwd}
              disabled={!entry.trusted}
            >
              {workspaceLabel(entry)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null;

  // 【補足】描画構成:
  // 1. 詳細画面を開いていない間だけ、上部に固定（sticky）ヘッダー（戻るボタン・タブ・ワークスペース選択）を出す。
  // 2. TabsContent ではアクティブタブに応じて子ページを 1 つだけ描画する（三項演算子の連鎖）。
  //    スキルタブは managedExtensions があれば管理ページの skills ビュー、MCP タブは managedMcp があれば管理ページ。
  // 3. 子ページの key に pageRevision と cwd を含め、タブ/ワークスペース切替時に状態をリセットする。
  //    管理モードで拡張機能も管理されている場合、MCP 管理ページの「拡張機能を開く」は同画面の拡張機能タブへ切り替える。
  return (
    <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
      {!detailOpen ? (
        <div className="sticky -top-4 z-10 -mx-5 -mt-4 flex flex-wrap items-center justify-between gap-3 border-b bg-background px-5 py-3">
          <div className="flex items-center gap-2">
            {showBackButton ? (
              <Button
                variant="ghost"
                size="icon"
                onClick={onClose}
                aria-label={t('plugins.backToChat')}
              >
                <ArrowLeftIcon />
              </Button>
            ) : null}
            <TabsList className="h-8" aria-label={t('plugins.sections')}>
              <TabsTrigger
                ref={activeTab === 'extensions' ? initialFocusRef : undefined}
                value="extensions"
              >
                {t('plugins.extensions')}
              </TabsTrigger>
              <TabsTrigger
                ref={activeTab === 'mcp' ? initialFocusRef : undefined}
                value="mcp"
              >
                {t('plugins.mcp')}
              </TabsTrigger>
              <TabsTrigger
                ref={activeTab === 'skills' ? initialFocusRef : undefined}
                value="skills"
              >
                {t('plugins.skills')}
              </TabsTrigger>
              <TabsTrigger
                ref={activeTab === 'agents' ? initialFocusRef : undefined}
                value="agents"
              >
                {t('plugins.agents')}
              </TabsTrigger>
            </TabsList>
          </div>
          {workspaceSelect(false)}
        </div>
      ) : null}

      <TabsContent value={activeTab} className="mt-0">
        {activeTab === 'skills' && managedSkills && !managedExtensions && (
          <p className="my-2 text-sm text-muted-foreground">
            {t('managed.creationSkillsFromSettings')}
          </p>
        )}
        {activeTab === 'extensions' ? (
          <ExtensionsManagerPage
            key={`extensions-${pageRevision}-${selectedWorkspaceCwd ?? ''}`}
            managed={managedExtensions}
            onClose={onClose}
            embedded={embedded}
            workspaceCwd={selectedWorkspaceCwd}
            workspaceControl={workspaceSelect(true)}
          />
        ) : activeTab === 'skills' && managedExtensions ? (
          <ManagedExtensionsManagerPage
            {...managedExtensions}
            view="skills"
            onClose={onClose}
          />
        ) : activeTab === 'skills' ? (
          <SkillsManagerPage
            key={`skills-${pageRevision}-${selectedWorkspaceCwd ?? ''}`}
            onClose={onClose}
            onUseSkill={onUseSkill}
            embedded={embedded}
            workspaceCwd={skillsWorkspace}
            workspaceControl={workspaceSelect(true)}
          />
        ) : activeTab === 'agents' ? (
          <AgentsManagerPage
            key={`agents-${pageRevision}`}
            onClose={onClose}
            embedded={embedded}
          />
        ) : managedMcp ? (
          <ManagedMcpManagerPage
            {...managedMcp}
            onOpenExtensions={
              managedExtensions
                ? () => setActiveTab('extensions')
                : managedMcp.onOpenExtensions
            }
          />
        ) : (
          <McpManagerPage
            key={`mcp-${pageRevision}-${selectedWorkspaceCwd ?? ''}`}
            onClose={onClose}
            embedded={embedded}
            workspaceCwd={selectedWorkspaceCwd}
            workspaceControl={workspaceSelect(true)}
          />
        )}
      </TabsContent>
    </Tabs>
  );
}
