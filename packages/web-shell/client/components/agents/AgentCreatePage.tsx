import { useEffect, useMemo, useRef, useState } from 'react';
import { SparklesIcon, XIcon } from 'lucide-react';
import {
  DAEMON_APPROVAL_MODES,
  useAgents,
  useMcp,
  useSettings,
  useTools,
  type DaemonWorkspaceAgentDetail,
  type DaemonWorkspaceMcpToolStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field';
import { Input } from '../ui/input';
import { ManagementNotice } from '../ui/management-notice';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { Textarea } from '../ui/textarea';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import {
  selectBuiltInTools,
  selectDiscoverableMcpServerNames,
} from './agent-tool-options';
import {
  AGENT_PROGRAMS,
  programLabel,
  runtimePrograms,
  type AgentProgramView,
} from '../workspace-agents/agents-view-logic';

// 【補足】このファイルの役割: エージェントの作成・編集フォーム画面。2 つのモードを持つ:
//   1. サブエージェント定義モード（既定）: .qwen/agents（workspace）または ~/.qwen/agents（global）に保存される
//      サブエージェント定義を作成/編集する。説明・システムプロンプト・ツール許可/禁止・MCP サーバー・フック・
//      承認モード・最大ターン数・色を設定し、useAgents() の createAgent / updateAgent でデーモンに保存する。
//   2. ワークスペースエージェントモード（onSaveWorkspaceAgent が渡された場合）: エージェント協調機能で
//      チャットに参加する常駐エージェントを作成する。実行場所（このコンピューター / 外部ランタイム）と
//      実行プログラム（Qwen Code / Claude Code / Codex）を選び、保存は呼び出し元のコールバックに委ねる。
// また「モデルで生成」ダイアログで、LLM にストリーミングで説明文・システムプロンプトを生成させられる。
// 主な呼び出し元: agents/AgentsManagerPage.tsx（作成・編集、モード 1）、
// workspace-agents/agents-route.tsx（ワークスペースエージェント作成、モード 2）。

// 【補足】props の説明（主なもの）:
//   - initialScope: 新規作成時の保存先（'workspace' = プロジェクト、'global' = ユーザー）
//   - agent: 渡されると編集モード（名前と保存先は変更不可）
//   - onCancel / onCreated: キャンセル時・保存成功時のコールバック（onCreated には保存したエージェント名）
//   - executionHosts: ワークスペースエージェントを実行できる外部ランタイム（ホスト）の一覧
interface AgentCreatePageProps {
  workspaceCwd?: string;
  initialScope?: 'workspace' | 'global';
  agent?: DaemonWorkspaceAgentDetail;
  onCancel: () => void;
  onCreated: (name: string) => void;
  executionHosts?: readonly {
    id: string;
    label: string;
    status: 'online' | 'offline';
    provider?: string;
    /** Program ids the runtime reported it can run. （そのランタイムが実行可能と報告したプログラム ID。） */
    programs?: readonly string[];
    workspaceCwd?: string;
  }[];
  /** Preselects the runtime, e.g. right after it joined. （ランタイムを事前選択する。例: ランタイムが参加した直後。） */
  initialHostId?: string;
  /**
   * Program ids this computer's daemon reported it can run. Absent (an older
   * daemon) means Qwen Code only.
   *
   * 日本語
   * このコンピューターのデーモンが実行可能と報告したプログラム ID。
   * 未指定（古いデーモン）の場合は Qwen Code のみを意味する。
   */
  localPrograms?: readonly string[];
  // 【補足】これが渡されるとワークスペースエージェントモードになる。execution は判別共用体（discriminated union）で、
  // mode が 'local' なら provider のみ、'managed-host' なら hostIds も持つ。mode の値で型が絞り込まれる。
  onSaveWorkspaceAgent?: (input: {
    name: string;
    description?: string;
    instructions?: string;
    agentType?: string;
    model?: string;
    maxConcurrentRuns: number;
    execution?:
      | { mode: 'local'; provider?: AgentProgramView }
      | {
          mode: 'managed-host';
          hostIds: string[];
          provider?: AgentProgramView;
        };
  }) => Promise<void>;
}

// 【補足】i18n の翻訳関数 t の型、および LLM 生成対象のフィールド（説明文 / システムプロンプト）。
type Translate = ReturnType<typeof useI18n>['t'];
type GenerationField = 'description' | 'systemPrompt';

// 【補足】テキストエリアに入力された JSON（フック設定）をパースする。空なら undefined、
// オブジェクト以外（配列・数値など）なら例外を投げる。JSON 構文エラーは JSON.parse が例外を投げ、handleSave の catch で表示される。
function parseRecord(
  value: string,
  label: string,
): Record<string, unknown> | undefined {
  if (!value.trim()) return undefined;
  const parsed: unknown = JSON.parse(value);
  if (!isRecord(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

// 【補足】型ガード（戻り値型 `value is ...`）。true を返した分岐では value が Record 型として扱われる。
// null と配列も typeof が 'object' になるため明示的に除外している。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】フォームに表示するエラーメッセージを作る。SDK のエラーは "POST /workspace/agents: ..." のように
// HTTP メソッドとパスが先頭に付くため、正規表現でその接頭辞を取り除く。
function formErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^[A-Z]+ \/\S+:\s*/, '');
}

// 【補足】Set を直接変更せずコピーしてから追加/削除する（React の状態は不変（immutable）に扱う必要があり、
// 同じ参照のままだと再レンダーされないため）。
function toggleSelection(
  current: Set<string>,
  name: string,
  checked: boolean,
): Set<string> {
  const next = new Set(current);
  if (checked) next.add(name);
  else next.delete(name);
  return next;
}

// 【補足】定数:
//   - approvalModes: 選択可能な承認モード（'inherit' = 親セッションの設定を継承 + デーモン共通のモード）
//   - NO_ROLE: Select は空文字の値を扱えないため「ロールなし」を表す番兵値【推測】
//   - MCP_DISCOVERY_POLL_MS / MAX_ATTEMPTS: MCP サーバーのツール探索完了を待つポーリング間隔（1.5 秒）と
//     最大回数（40 回 = 約 60 秒）
const approvalModes = ['inherit', ...DAEMON_APPROVAL_MODES];
const NO_ROLE = '__none__';
const MCP_DISCOVERY_POLL_MS = 1_500;
const MCP_DISCOVERY_MAX_ATTEMPTS = 40;

export function AgentCreatePage({
  initialScope = 'global',
  agent,
  onCancel,
  onCreated,
  executionHosts = [],
  workspaceCwd,
  initialHostId,
  localPrograms,
  onSaveWorkspaceAgent,
}: AgentCreatePageProps) {
  const { t } = useI18n();
  // 【補足】コールバックの有無でモードを判定する（上記ファイル冒頭の補足を参照）。
  const workspaceAgentMode = onSaveWorkspaceAgent !== undefined;
  const {
    createAgent,
    updateAgent,
    generateContent,
    agents: roles,
  } = useAgents({
    // The role list is only offered when creating a workspace Agent.
    // ロール（既存のサブエージェント定義）一覧は、ワークスペースエージェントの作成時にのみ提示される。
    autoLoad: workspaceAgentMode,
  });
  // 【補足】ツール・MCP は下の useEffect（initializeCatalogs）で順序立てて読み込むため autoLoad: false。
  // 設定（settings）はサブエージェント定義モードでのみ必要（MCP サーバー設定の参照に使う）。
  // 以下で各リソースの関数をローカル変数に取り出しているのは、useEffect の依存配列に安定した関数参照を
  // 並べるため【推測】（オブジェクト全体を依存にすると毎回再実行される恐れがある）。
  const toolsResource = useTools({ autoLoad: false });
  const mcpResource = useMcp({ autoLoad: false });
  const settingsResource = useSettings({
    autoLoad: !workspaceAgentMode,
  });
  const loadMcpTools = mcpResource.loadTools;
  const initializeMcp = mcpResource.initialize;
  const reloadMcpConfig = mcpResource.reloadConfig;
  const reloadMcp = mcpResource.reload;
  const preheatAcp = toolsResource.preheat;
  const reloadTools = toolsResource.reload;
  // 【補足】フォームの状態。編集モードでは既存エージェント（agent）の値で初期化する。
  // ツール選択の初期値: tools に '*'（全ツール許可）が含まれる場合は「個別選択なし」として空集合にする。
  const existingScope = agent?.level === 'user' ? 'global' : 'workspace';
  const [scope, setScope] = useState<'workspace' | 'global'>(
    agent ? existingScope : initialScope,
  );
  const [name, setName] = useState(agent?.name ?? '');
  const [description, setDescription] = useState(agent?.description ?? '');
  const [systemPrompt, setSystemPrompt] = useState(agent?.systemPrompt ?? '');
  const [selectedTools, setSelectedTools] = useState(
    () => new Set(agent?.tools?.includes('*') ? [] : (agent?.tools ?? [])),
  );
  const [disallowedTools, setDisallowedTools] = useState(
    () => new Set(agent?.disallowedTools ?? []),
  );
  const [model, setModel] = useState(agent?.model ?? '');
  const [approvalMode, setApprovalMode] = useState(
    agent?.approvalMode ?? 'inherit',
  );
  // 【補足】'bubble' は通常の選択肢に含めないが、既存エージェントが 'bubble' の場合だけ表示用に追加する
  // （下の SelectItem では disabled にして新たに選べないようにしている）。
  const selectableApprovalModes =
    approvalMode === 'bubble' ? [...approvalModes, 'bubble'] : approvalModes;
  const [maxTurns, setMaxTurns] = useState(agent?.maxTurns?.toString() ?? '');
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState('1');
  // What this computer can run; Qwen Code when the daemon reported nothing.
  // このコンピューターで実行できるもの。デーモンが何も報告しなかった場合は Qwen Code。
  const localRuntimePrograms = runtimePrograms({ programs: localPrograms });
  // Undefined when the chosen runtime offers no program at all: nothing is
  // selected and Save stays disabled, rather than asserting Qwen Code.
  //
  // 日本語
  // 選択したランタイムがプログラムを 1 つも提供しない場合は undefined。Qwen Code を勝手に仮定するのではなく、
  // 何も選択されていない状態にして「保存」を無効のままにする。
  // 【補足】初期値は initialHostId のホストが提供する先頭のプログラム（ホスト指定が無ければローカルの先頭）。
  const [executionProvider, setExecutionProvider] = useState<
    AgentProgramView | undefined
  >(() => {
    const initialHost = executionHosts.find(
      (host) => host.id === initialHostId,
    );
    const offered = initialHost
      ? runtimePrograms(initialHost)
      : localRuntimePrograms;
    return offered[0];
  });
  const [executionHostIds, setExecutionHostIds] = useState(
    () => new Set<string>(initialHostId ? [initialHostId] : []),
  );
  const [role, setRole] = useState('');
  const [color, setColor] = useState(agent?.color ?? 'inherit');
  const [selectedMcpServers, setSelectedMcpServers] = useState(
    () => new Set(Object.keys(agent?.mcpServers ?? {})),
  );
  const [hooks, setHooks] = useState(
    agent?.hooks ? JSON.stringify(agent.hooks, null, 2) : '',
  );
  // 【補足】LLM 生成ダイアログ関連の状態と、ツールカタログ（組み込み/MCP ツール一覧）の読み込み状態。
  const [generationOpen, setGenerationOpen] = useState(false);
  const [generationPrompt, setGenerationPrompt] = useState('');
  const [generatedDescription, setGeneratedDescription] = useState('');
  const [generatedSystemPrompt, setGeneratedSystemPrompt] = useState('');
  const [mcpTools, setMcpTools] = useState<
    Record<string, DaemonWorkspaceMcpToolStatus[]>
  >({});
  const [mcpToolsLoading, setMcpToolsLoading] = useState(false);
  const [mcpToolsError, setMcpToolsError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [generatingFields, setGeneratingFields] = useState(
    () => new Set<GenerationField>(),
  );
  const [error, setError] = useState<string | null>(null);
  const [generationError, setGenerationError] = useState<string | null>(null);
  // 【補足】useRef は再レンダーを起こさずに値を保持する入れ物（.current で読み書き）。
  //   - generationRunRef: フィールドごとの「生成実行 ID」。キャンセルや再実行のたびに増やし、
  //     古い（もう不要な）ストリームの結果を画面に反映しないための世代番号として使う。
  //   - abortRef: 実行中の生成リクエストを中断する AbortController（フィールドごと）。
  //     Partial<Record<...>> は全キーが省略可能な型（実行中のフィールドだけ値を持つ）。
  const generationRunRef = useRef<Record<GenerationField, number>>({
    description: 0,
    systemPrompt: 0,
  });
  const abortRef = useRef<Partial<Record<GenerationField, AbortController>>>(
    {},
  );

  const builtInTools = useMemo(
    () => selectBuiltInTools(toolsResource.tools, mcpTools),
    [mcpTools, toolsResource.tools],
  );
  // 【補足】MCP サーバー関連の派生値:
  //   - mcpServers: デーモンが報告する MCP サーバーの状態一覧
  //   - effectiveMcpServers: 設定の mcpServers。global 保存なら user 設定のみ、workspace 保存なら
  //     有効値（effective = user + プロジェクト設定をマージした値）を使う。global なエージェントが
  //     プロジェクト固有の MCP サーバーを参照しないようにするため【推測】。
  //   - selectableMcpServers: 設定に存在する、既存エージェントが既に持っている、または workspace 保存で
  //     状態にサーバー設定がある、のいずれかを満たすサーバーだけを選択肢にする
  //   - activeMcpServerKey: サーバー名を NUL 文字で連結した文字列。配列は毎回新しい参照になるため、
  //     内容が変わったときだけ useEffect を再実行させるキーとして使う。
  const mcpServers = useMemo(
    () => mcpResource.status?.servers ?? [],
    [mcpResource.status?.servers],
  );
  const effectiveMcpServers = useMemo(() => {
    const values = settingsResource.settings.find(
      (setting) => setting.key === 'mcpServers',
    )?.values;
    const value = scope === 'global' ? values?.user : values?.effective;
    return isRecord(value) ? value : {};
  }, [scope, settingsResource.settings]);
  const selectableMcpServers = useMemo(
    () =>
      mcpServers.filter((server) => {
        if (isRecord(effectiveMcpServers[server.name])) return true;
        if (isRecord(agent?.mcpServers?.[server.name])) return true;
        return scope === 'workspace' && isRecord(server.config);
      }),
    [agent?.mcpServers, effectiveMcpServers, mcpServers, scope],
  );
  const activeMcpServerNames = useMemo(
    () => selectDiscoverableMcpServerNames(selectableMcpServers),
    [selectableMcpServers],
  );
  const activeMcpServerKey = activeMcpServerNames.join('\0');

  // A workspace Agent needs only a name: a role or the defaults cover the rest.
  // ワークスペースエージェントに必要なのは名前だけ。残りはロールか既定値でまかなわれる。
  // 【補足】サブエージェント定義モードでは名前・説明・システムプロンプトの 3 つが必須。
  const canSave = Boolean(
    name.trim() &&
      (workspaceAgentMode || (description.trim() && systemPrompt.trim())) &&
      // A runtime that offers no program cannot run the agent.
      // プログラムを 1 つも提供しないランタイムではエージェントを実行できない。
      (!workspaceAgentMode || executionProvider !== undefined),
  );

  // 【補足】アンマウント時（空の依存配列 [] の useEffect のクリーンアップ）に、実行中の LLM 生成をすべて中断する。
  // `() => () => {...}` は「クリーンアップ関数を返す関数」。
  useEffect(
    () => () => {
      for (const controller of Object.values(abortRef.current)) {
        controller?.abort();
      }
    },
    [],
  );

  // 【補足】ツールカタログの初期化（サブエージェント定義モードのみ）。手順:
  //   1. preheatAcp(5 秒): デーモンの ACP（Agent Client Protocol）子プロセスを事前起動する。ツール一覧は
  //      実際のエージェントランタイムから取得するため、起動していないと取得できない【推測】。
  //   2. reloadTools(): 組み込みツール一覧を取得。エラーがあれば例外にして表示する。
  //   3. initializeMcp(): MCP の初期化を要求。受理されなかった（既に初期化済み等）場合は設定を再読込する。
  //   4. 1.5 秒間隔で最大 40 回 reloadMcp() をポーリングし、MCP サーバーのツール探索（discovery）が
  //      完了するか、「初期化済みでサーバーが 0 件」になるまで待つ。終わらなければタイムアウトエラー。
  // active フラグで、アンマウント後に状態を更新しないようにしている（各 await の後で確認）。
  useEffect(() => {
    if (workspaceAgentMode) {
      setCatalogLoading(false);
      return;
    }
    let active = true;
    const initializeCatalogs = async () => {
      setCatalogLoading(true);
      setCatalogError(null);
      try {
        const preheat = await preheatAcp(5_000);
        if (!preheat.ready)
          throw new Error(t('agent.create.tools.preheatFailed'));
        if (!active) return;
        const tools = await reloadTools();
        if (!tools) throw new Error(t('agent.create.tools.loadFailed'));
        if (tools.errors?.length) {
          throw new Error(
            tools.errors
              .map((item) => item.error || item.hint || item.kind)
              .join('\n'),
          );
        }

        const initialization = await initializeMcp();
        if (!initialization.accepted) await reloadMcpConfig();
        let discoveryFinished = false;
        for (
          let attempt = 0;
          attempt < MCP_DISCOVERY_MAX_ATTEMPTS;
          attempt += 1
        ) {
          await new Promise((resolve) =>
            window.setTimeout(resolve, MCP_DISCOVERY_POLL_MS),
          );
          if (!active) return;
          const status = await reloadMcp();
          if (!status) continue;
          if (status.errors?.length) {
            throw new Error(
              status.errors
                .map((item) => item.error || item.hint || item.kind)
                .join('\n'),
            );
          }
          if (
            status.discoveryState === 'completed' ||
            (status.initialized &&
              status.discoveryState === 'not_started' &&
              status.servers.length === 0)
          ) {
            discoveryFinished = true;
            break;
          }
        }
        if (!discoveryFinished) {
          throw new Error(t('mcp.discovery.timeout'));
        }
      } catch (nextError) {
        if (active) {
          setCatalogError(
            nextError instanceof Error ? nextError.message : String(nextError),
          );
        }
      } finally {
        if (active) setCatalogLoading(false);
      }
    };
    void initializeCatalogs();
    return () => {
      active = false;
    };
  }, [
    initializeMcp,
    preheatAcp,
    reloadMcp,
    reloadMcpConfig,
    reloadTools,
    t,
    workspaceAgentMode,
  ]);

  // 【補足】カタログ初期化完了後、選択可能な接続済み MCP サーバーごとのツール一覧を並列取得する。
  // Promise.all で全サーバー分を同時に読み込み、有効（isValid）なツールだけを mcpTools（サーバー名 → ツール一覧）に格納する。
  // サーバーごとのエラーは集めて改行区切りで表示する（1 つ失敗しても他のサーバーのツールは表示される）。
  useEffect(() => {
    if (workspaceAgentMode) return;
    if (catalogLoading) return;
    if (!activeMcpServerKey) {
      setMcpTools({});
      return;
    }
    let active = true;
    setMcpToolsLoading(true);
    setMcpToolsError(null);
    Promise.all(
      activeMcpServerNames.map(async (serverName) => {
        const status = await loadMcpTools(serverName);
        return {
          serverName,
          tools: status.tools.filter((tool) => tool.isValid),
          error: status.errors?.length
            ? `${serverName}: ${status.errors
                .map((item) => item.error || item.hint || item.kind)
                .join(', ')}`
            : undefined,
        };
      }),
    )
      .then((entries) => {
        if (!active) return;
        setMcpTools(
          Object.fromEntries(
            entries.map(({ serverName, tools }) => [serverName, tools]),
          ),
        );
        const errors = entries.flatMap(({ error }) => (error ? [error] : []));
        setMcpToolsError(errors.length > 0 ? errors.join('\n') : null);
      })
      .catch((nextError: unknown) => {
        if (active) {
          setMcpToolsError(
            nextError instanceof Error ? nextError.message : String(nextError),
          );
        }
      })
      .finally(() => {
        if (active) setMcpToolsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    activeMcpServerKey,
    activeMcpServerNames,
    catalogLoading,
    loadMcpTools,
    workspaceAgentMode,
  ]);

  // 【補足】生成ダイアログの開閉。閉じるときは両フィールドの生成を中断し、世代番号を進めて
  // 遅れて届くストリームの結果を無視させる。
  function setGenerationDialogOpen(open: boolean): void {
    if (!open) {
      for (const field of ['description', 'systemPrompt'] as const) {
        generationRunRef.current[field] += 1;
        abortRef.current[field]?.abort();
        delete abortRef.current[field];
      }
      setGeneratingFields(new Set());
    }
    setGenerationOpen(open);
  }

  // 【補足】ダイアログを開くとき、現在のフォームの値を生成結果欄の初期値としてコピーする。
  function openGenerationDialog(): void {
    setGeneratedDescription(description);
    setGeneratedSystemPrompt(systemPrompt);
    setGenerationError(null);
    setGenerationOpen(true);
  }

  // 【補足】特定フィールドの生成だけを中断する（世代番号を進め、AbortController で HTTP ストリームも止める）。
  function cancelGeneration(field: GenerationField): void {
    generationRunRef.current[field] += 1;
    abortRef.current[field]?.abort();
    delete abortRef.current[field];
    setGeneratingFields((current) => {
      const next = new Set(current);
      next.delete(field);
      return next;
    });
  }

  // 【補足】LLM による説明文 / システムプロンプトの生成。処理の流れ:
  //   1. 要件テキストが空、または同じフィールドが生成中なら何もしない。
  //   2. 世代番号 runId を発行し、AbortController を登録して「生成中」状態にする。
  //   3. ユーザーの要件の後ろに、出力形式を指示する英語の接尾辞（suffix）を付けたプロンプトを作る
  //      （説明文なら「1 文の説明のみ」、プロンプトなら「システムプロンプト本文のみ」を返すよう指示）。
  //   4. generateContent() は非同期ジェネレーター（AsyncGenerator）で、デーモンからのストリーミング応答を
  //      `for await` で 1 イベントずつ受け取る。'delta' は追記して逐次表示、'error' は例外にする。
  //      ループ中に世代番号が変わった（キャンセル・再実行された）ら即座に抜ける。
  //   5. 完了したら前後の空白を除いた結果を確定する。中断やキャンセルによる例外はエラー表示しない。
  //   6. finally: 自分が最新の実行である場合のみ「生成中」状態と AbortController を片付ける。
  // 呼び出し先: client/daemon/workspace/actions.ts の generateContent → SDK の generateWorkspaceContent。
  async function handleGenerate(field: GenerationField) {
    const request = generationPrompt.trim();
    if (!request || abortRef.current[field]) return;
    const runId = generationRunRef.current[field] + 1;
    generationRunRef.current[field] = runId;
    const controller = new AbortController();
    abortRef.current[field] = controller;
    setGeneratingFields((current) => new Set(current).add(field));
    setGenerationError(null);
    const setGeneratedValue =
      field === 'description'
        ? setGeneratedDescription
        : setGeneratedSystemPrompt;
    setGeneratedValue('');
    try {
      const suffix =
        field === 'description'
          ? `Return only a concise one-sentence ${workspaceAgentMode ? 'persistent Agent' : 'subagent'} description explaining when this agent should be used. Do not return JSON, Markdown, a label, or commentary.`
          : `Return only the complete ${workspaceAgentMode ? 'persistent Agent' : 'subagent'} system prompt. Do not return JSON, a Markdown code block, a name, a description, or commentary.`;
      let generated = '';
      for await (const event of generateContent(`${request}\n\n${suffix}`, {
        signal: controller.signal,
      })) {
        if (generationRunRef.current[field] !== runId) return;
        if (event.type === 'delta') {
          generated += event.text;
          setGeneratedValue(generated);
        } else if (event.type === 'error') {
          throw new Error(event.message);
        }
      }
      if (generationRunRef.current[field] !== runId) return;
      setGeneratedValue(generated.trim());
    } catch (nextError) {
      if (
        generationRunRef.current[field] !== runId ||
        controller.signal.aborted
      )
        return;
      setGenerationError(
        t('agent.create.generateFailed', {
          error:
            nextError instanceof Error ? nextError.message : String(nextError),
        }),
      );
    } finally {
      if (generationRunRef.current[field] === runId) {
        setGeneratingFields((current) => {
          const next = new Set(current);
          next.delete(field);
          return next;
        });
        if (abortRef.current[field] === controller) {
          delete abortRef.current[field];
        }
      }
    }
  }

  // 【補足】生成結果をフォームの説明・システムプロンプトに反映してダイアログを閉じる。
  // 名前が use で始まるが React フックではない（通常のイベントハンドラー）点に注意。
  function useGeneratedDraft(): void {
    setDescription(generatedDescription.trim());
    setSystemPrompt(generatedSystemPrompt.trim());
    setGenerationDialogOpen(false);
  }

  // 【補足】エージェント定義に埋め込む MCP サーバー設定を決める。優先順位:
  //   1. 既存エージェントが持っている設定 → 2. 設定ファイルの値（effectiveMcpServers）→
  //   3. workspace 保存の場合のみ、デーモンの状態に含まれる設定。どれも無ければ undefined（保存対象外）。
  function mcpServerConfig(
    serverName: string,
  ): Record<string, unknown> | undefined {
    const existing = agent?.mcpServers?.[serverName];
    if (isRecord(existing)) return existing;
    const effective = effectiveMcpServers[serverName];
    if (isRecord(effective)) return effective;
    const statusConfig =
      scope === 'workspace'
        ? mcpServers.find((server) => server.name === serverName)?.config
        : undefined;
    return isRecord(statusConfig) ? statusConfig : undefined;
  }

  // 【補足】保存処理。
  // ■ ワークスペースエージェントモード: 同時実行数（1〜8 の整数）を検証し、値のある項目だけを
  //   スプレッド構文 `...(cond ? {...} : {})` で入力オブジェクトに含めて onSaveWorkspaceAgent を呼ぶ。
  //   実行場所: 外部ホストが選択されていれば 'managed-host'、このコンピューターで Qwen Code 以外
  //   （Claude Code / Codex）なら 'local'、ローカルの Qwen Code なら execution 自体を省略する。
  //   `'managed-host' as const` はリテラル型として扱わせるための指定（string に広がるのを防ぐ）。
  // ■ サブエージェント定義モード: 最大ターン数（正の安全な整数）とフック JSON を検証し、選択された
  //   MCP サーバーの設定を集める。編集時は空でも空配列/空オブジェクト/null を送って既存値を「消去」し、
  //   新規作成時は空なら undefined にして項目自体を省略する（作成と更新で「未指定」の意味が異なるため）。
  //   'inherit' の承認モード・色は「設定しない」を意味するので null / undefined に変換する。
  // エラーは formErrorMessage で整形してフォーム上部に表示する。
  async function handleSave() {
    if (!canSave) {
      setError(t('agent.create.required'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (onSaveWorkspaceAgent) {
        const concurrency = Number(maxConcurrentRuns);
        if (
          !Number.isInteger(concurrency) ||
          concurrency < 1 ||
          concurrency > 8
        ) {
          throw new Error(t('collab.agent.concurrencyInvalid'));
        }
        const trimmedName = name.trim();
        await onSaveWorkspaceAgent({
          name: trimmedName,
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(systemPrompt.trim() ? { instructions: systemPrompt.trim() } : {}),
          ...(role ? { agentType: role } : {}),
          ...(model.trim() ? { model: model.trim() } : {}),
          maxConcurrentRuns: concurrency,
          ...(executionHostIds.size > 0
            ? {
                execution: {
                  mode: 'managed-host' as const,
                  hostIds: [...executionHostIds],
                  ...(executionProvider ? { provider: executionProvider } : {}),
                },
              }
            : executionProvider && executionProvider !== 'qwen'
              ? {
                  // Claude Code or Codex on this computer.
                  // このコンピューター上の Claude Code または Codex。
                  execution: {
                    mode: 'local' as const,
                    provider: executionProvider,
                  },
                }
              : {}),
        });
        onCreated(trimmedName);
        return;
      }
      const parsedMaxTurns = maxTurns.trim()
        ? Number(maxTurns.trim())
        : undefined;
      if (
        parsedMaxTurns !== undefined &&
        (!Number.isSafeInteger(parsedMaxTurns) || parsedMaxTurns <= 0)
      ) {
        throw new Error(t('agent.create.maxTurnsInvalid'));
      }
      const allowed = [...selectedTools];
      const denied = [...disallowedTools];
      const parsedHooks = parseRecord(hooks, 'hooks');
      const selectedServerConfigs = Object.fromEntries(
        [...selectedMcpServers].flatMap((serverName) => {
          const config = mcpServerConfig(serverName);
          return config ? [[serverName, config]] : [];
        }),
      );
      const fields = {
        description: description.trim(),
        systemPrompt: systemPrompt.trim(),
        tools: agent ? allowed : allowed.length > 0 ? allowed : undefined,
        disallowedTools: agent
          ? denied
          : denied.length > 0
            ? denied
            : undefined,
        mcpServers: agent
          ? selectedServerConfigs
          : Object.keys(selectedServerConfigs).length > 0
            ? selectedServerConfigs
            : undefined,
        hooks: agent ? (parsedHooks ?? {}) : parsedHooks,
      };
      const result = agent
        ? await updateAgent(
            agent.name,
            {
              ...fields,
              model: model.trim() || null,
              approvalMode: approvalMode === 'inherit' ? null : approvalMode,
              maxTurns: parsedMaxTurns ?? null,
              color: color === 'inherit' ? null : color,
            },
            scope,
          )
        : await createAgent({
            name: name.trim(),
            scope,
            ...fields,
            model: model.trim() || undefined,
            approvalMode: approvalMode === 'inherit' ? undefined : approvalMode,
            maxTurns: parsedMaxTurns,
            color: color === 'inherit' ? undefined : color,
          });
      onCreated(result.agent.name);
    } catch (nextError) {
      setError(formErrorMessage(nextError));
    } finally {
      setBusy(false);
    }
  }

  // 【補足】画面構成:
  //   - 見出しと「モデルで生成」ボタン、エラー通知
  //   - タブ（overview / prompt / tools / mcp / hooks）。ワークスペースエージェントモードではタブ一覧を出さず overview のみ表示。
  //     overview: 保存先・名前（編集時は変更不可）・ロール・指示・説明・モデル、さらにモードに応じて
  //       同時実行数・実行場所・実行プログラム（即時実行関数 `(() => {...})()` で計算してから描画）、
  //       または承認モード・最大ターン数・色
  //     tools: 許可ツール / 禁止ツールをそれぞれ ToolPicker で選択
  //     mcp: McpServerPicker で MCP サーバーを選択、hooks: フック設定を JSON で入力
  //   - キャンセル / 保存ボタン、LLM 生成ダイアログ
  // 外部ホストを選択するとロールとモデルはリセット・無効化される（ホスト側のペルソナを使うため【推測】）。
  return (
    <div className="flex w-full max-w-5xl flex-col gap-6">
      <div className="flex items-start justify-between gap-4">
        <h1 className="text-xl font-semibold text-balance">
          {workspaceAgentMode
            ? t('collab.agent.new')
            : agent
              ? t('agent.edit')
              : t('agent.create')}
        </h1>
        <Button type="button" variant="outline" onClick={openGenerationDialog}>
          <SparklesIcon data-icon="inline-start" />
          {t('agent.create.modelGenerate')}
        </Button>
      </div>

      {error ? (
        <ManagementNotice
          tone="error"
          noticeKey={error}
          closeLabel={t('common.close')}
          onDismiss={() => setError(null)}
        >
          {error}
        </ManagementNotice>
      ) : null}

      {workspaceAgentMode && (
        <p className="text-sm text-muted-foreground">
          {t('collab.agent.joins', {
            project: workspaceCwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? '',
          })}
        </p>
      )}
      <Tabs defaultValue="overview">
        {!workspaceAgentMode && (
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
        )}

        <TabsContent value="overview" className="pt-4">
          <FieldGroup className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {!workspaceAgentMode ? (
              <Field>
                <FieldLabel htmlFor="agent-scope">
                  {t('agent.create.scope')}
                </FieldLabel>
                <Select
                  value={scope}
                  disabled={Boolean(agent)}
                  onValueChange={(value) =>
                    setScope(value as 'workspace' | 'global')
                  }
                >
                  <SelectTrigger id="agent-scope" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="workspace">
                      {t('agent.create.project.cli')}
                    </SelectItem>
                    <SelectItem value="global">
                      {t('agent.create.user.cli')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            ) : null}

            <Field>
              <FieldLabel htmlFor="agent-name">
                {t('agent.create.name')}
              </FieldLabel>
              <Input
                id="agent-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('agent.create.namePlaceholder')}
                disabled={Boolean(agent)}
              />
              <FieldDescription>
                {workspaceAgentMode
                  ? t('collab.agent.nameHelp')
                  : t('agent.create.nameHelp')}
              </FieldDescription>
            </Field>

            {workspaceAgentMode && (
              <Field>
                <FieldLabel htmlFor="agent-role">
                  {t('collab.agent.role')}
                </FieldLabel>
                <Select
                  value={role || NO_ROLE}
                  disabled={executionHostIds.size > 0}
                  onValueChange={(value) =>
                    setRole(value === NO_ROLE ? '' : value)
                  }
                >
                  <SelectTrigger id="agent-role" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_ROLE}>
                      {t('collab.agent.roleNone')}
                    </SelectItem>
                    {roles.map((entry) => (
                      <SelectItem key={entry.name} value={entry.name}>
                        {entry.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>
                  {t('collab.agent.roleHint')}
                </FieldDescription>
              </Field>
            )}
            {workspaceAgentMode && (
              <Field className="lg:col-span-2">
                <FieldLabel htmlFor="agent-workspace-prompt">
                  {t('collab.agent.instructions')}
                </FieldLabel>
                <Textarea
                  id="agent-workspace-prompt"
                  value={systemPrompt}
                  onChange={(event) => setSystemPrompt(event.target.value)}
                  rows={6}
                  placeholder={t('collab.agent.instructionsHint')}
                />
              </Field>
            )}
            <Field className="lg:col-span-2">
              <FieldLabel htmlFor="agent-description">
                {workspaceAgentMode
                  ? t('collab.agent.description')
                  : t('agent.create.description')}
              </FieldLabel>
              <Textarea
                id="agent-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder={t('agent.create.manualDescPlaceholder')}
                rows={3}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="agent-model">
                {t('agent.create.model')}
              </FieldLabel>
              <Input
                id="agent-model"
                disabled={workspaceAgentMode && executionHostIds.size > 0}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder="inherit / fast / provider:model"
              />
            </Field>

            {workspaceAgentMode ? (
              <>
                <Field>
                  <FieldLabel htmlFor="agent-concurrency">
                    {t('collab.agent.concurrency')}
                  </FieldLabel>
                  <Input
                    id="agent-concurrency"
                    type="number"
                    min="1"
                    max="8"
                    step="1"
                    value={maxConcurrentRuns}
                    onChange={(event) =>
                      setMaxConcurrentRuns(event.target.value)
                    }
                  />
                </Field>
                <Field className="lg:col-span-2">
                  <FieldLabel>{t('collab.agent.runsOn')}</FieldLabel>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="flex items-start gap-2 rounded-md border border-border p-3 text-sm">
                      <input
                        type="radio"
                        name="agent-execution-location"
                        checked={executionHostIds.size === 0}
                        onChange={() => {
                          setExecutionHostIds(new Set());
                          setExecutionProvider(localRuntimePrograms[0]);
                        }}
                      />
                      <span>
                        {t('collab.agent.thisComputer')}
                        <span className="block break-all text-xs text-muted-foreground">
                          {workspaceCwd}
                        </span>
                      </span>
                    </label>
                    {executionHosts.map((host) => (
                      <label
                        key={host.id}
                        className="flex items-start gap-2 rounded-md border border-border p-3 text-sm"
                      >
                        <input
                          type="radio"
                          name="agent-execution-location"
                          checked={executionHostIds.has(host.id)}
                          onChange={() => {
                            setExecutionHostIds(new Set([host.id]));
                            // The first program this runtime runs; a runtime
                            // that offers only Claude Code or Codex has no
                            // Qwen Code to fall back to.
                            // このランタイムが実行する先頭のプログラム。
                            // Claude Code か Codex しか提供しないランタイムには
                            // フォールバック先の Qwen Code がない。
                            setExecutionProvider(runtimePrograms(host)[0]);
                            setRole('');
                            setModel('');
                          }}
                        />
                        <span>
                          {host.label}
                          {host.status === 'offline' && (
                            <span className="ml-2 text-xs text-muted-foreground">
                              {t('collab.agentStatus.offline')}
                            </span>
                          )}
                          <span className="block break-all text-xs text-muted-foreground">
                            {host.workspaceCwd ?? t('collab.agent.cwdUnknown')}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <FieldDescription>
                    {t(
                      executionHostIds.size > 0
                        ? 'collab.agent.hostPersona'
                        : 'collab.agent.runsOnHint',
                    )}
                  </FieldDescription>
                </Field>
                {(() => {
                  // Only what the chosen runtime reported it can run is
                  // selectable; the rest say why not.
                  // 選択したランタイムが実行可能と報告したものだけを選択でき、
                  // それ以外には選べない理由を表示する。
                  const host = executionHosts.find((entry) =>
                    executionHostIds.has(entry.id),
                  );
                  // This computer offers what its daemon's probe found; an
                  // older daemon that reports nothing runs Qwen Code only.
                  // このコンピューターはデーモンの調査で見つかったものを提供する。
                  // 何も報告しない古いデーモンは Qwen Code のみを実行する。
                  const offered = host
                    ? runtimePrograms(host)
                    : localRuntimePrograms;
                  const missing = (provider: AgentProgramView) =>
                    offered.includes(provider)
                      ? undefined
                      : host || localPrograms !== undefined
                        ? t('collab.agent.programMissing')
                        : t('collab.agent.programLocal');
                  return (
                    <Field className="lg:col-span-2">
                      <FieldLabel>{t('collab.runtime.program')}</FieldLabel>
                      <div
                        role="radiogroup"
                        aria-label={t('collab.runtime.program')}
                        className="grid gap-2 sm:grid-cols-2"
                      >
                        {AGENT_PROGRAMS.map((provider) => {
                          const reason = missing(provider);
                          return (
                            <label
                              key={provider}
                              className="flex items-start gap-2 rounded-md border border-border p-3 text-sm has-[:disabled]:opacity-60"
                            >
                              <input
                                type="radio"
                                name="agent-execution-provider"
                                disabled={reason !== undefined}
                                checked={executionProvider === provider}
                                onChange={() => setExecutionProvider(provider)}
                              />
                              <span>
                                {programLabel(provider)}
                                {reason && (
                                  <span className="block text-xs text-muted-foreground">
                                    {reason}
                                  </span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </Field>
                  );
                })()}
                <Field className="lg:col-span-2">
                  <FieldDescription>
                    {t('collab.agent.afterCreate')}
                  </FieldDescription>
                </Field>
              </>
            ) : (
              <>
                <Field>
                  <FieldLabel htmlFor="agent-approval">
                    {t('agent.create.approvalMode')}
                  </FieldLabel>
                  <Select value={approvalMode} onValueChange={setApprovalMode}>
                    <SelectTrigger id="agent-approval" className="w-full">
                      <SelectValue>
                        {approvalModeLabel(approvalMode, t)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {selectableApprovalModes.map((value) => (
                        <SelectItem
                          key={value}
                          value={value}
                          disabled={value === 'bubble'}
                        >
                          {approvalModeLabel(value, t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription>
                    {approvalModeDescription(approvalMode, t)}
                  </FieldDescription>
                </Field>

                <Field>
                  <FieldLabel htmlFor="agent-max-turns">
                    {t('agent.create.maxTurns')}
                  </FieldLabel>
                  <Input
                    id="agent-max-turns"
                    type="number"
                    min="1"
                    step="1"
                    value={maxTurns}
                    onChange={(event) => setMaxTurns(event.target.value)}
                  />
                  <FieldDescription>
                    {t('agent.create.maxTurnsHelp')}
                  </FieldDescription>
                </Field>

                <Field>
                  <FieldLabel htmlFor="agent-color">
                    {t('agent.create.color')}
                  </FieldLabel>
                  <Select value={color} onValueChange={setColor}>
                    <SelectTrigger id="agent-color" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {[
                        'inherit',
                        'auto',
                        'red',
                        'blue',
                        'green',
                        'yellow',
                        'purple',
                        'orange',
                        'pink',
                        'cyan',
                      ].map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </>
            )}
          </FieldGroup>
        </TabsContent>

        {!workspaceAgentMode && (
          <TabsContent value="prompt" className="pt-4">
            <Field>
              <Textarea
                id="agent-prompt"
                aria-label={t('agent.create.prompt')}
                value={systemPrompt}
                onChange={(event) => setSystemPrompt(event.target.value)}
                placeholder={t('agent.create.promptPlaceholder.cli')}
                rows={16}
                className="min-h-80 max-h-[60vh] overflow-y-auto"
              />
              <FieldDescription>
                {t('agent.create.promptHelp')}
              </FieldDescription>
            </Field>
          </TabsContent>
        )}

        <TabsContent value="tools" className="pt-4">
          <FieldGroup>
            <Field>
              <FieldLabel>{t('agent.create.tools')}</FieldLabel>
              <FieldDescription>
                {t('agent.create.toolsSelectHelp')}
              </FieldDescription>
              <ToolPicker
                idPrefix="agent-allowed-tool"
                selection={selectedTools}
                onSelectionChange={setSelectedTools}
                builtInTools={builtInTools}
                mcpServers={selectableMcpServers}
                mcpTools={mcpTools}
                t={t}
              />
              {catalogLoading || mcpToolsLoading ? (
                <LoadingRow label={t('agent.create.tools.initializing')} />
              ) : null}
              {catalogError || mcpToolsError ? (
                <div className="whitespace-pre-wrap text-sm text-destructive">
                  {catalogError || mcpToolsError}
                </div>
              ) : null}
            </Field>

            <Field>
              <FieldLabel>{t('agent.create.disallowedTools')}</FieldLabel>
              <ToolPicker
                idPrefix="agent-disallowed-tool"
                selection={disallowedTools}
                onSelectionChange={setDisallowedTools}
                builtInTools={builtInTools}
                mcpServers={selectableMcpServers}
                mcpTools={mcpTools}
                t={t}
              />
            </Field>
          </FieldGroup>
        </TabsContent>

        <TabsContent value="mcp" className="pt-4">
          <Field>
            <FieldLabel>{t('agent.create.mcpServers')}</FieldLabel>
            <McpServerPicker
              selection={selectedMcpServers}
              onSelectionChange={setSelectedMcpServers}
              servers={selectableMcpServers}
              t={t}
            />
            {settingsResource.loading ? (
              <LoadingRow label={t('common.loading')} />
            ) : settingsResource.error ? (
              <ErrorRow error={settingsResource.error} />
            ) : null}
          </Field>
        </TabsContent>

        <TabsContent value="hooks" className="pt-4">
          <Field>
            <FieldLabel htmlFor="agent-hooks">Hooks</FieldLabel>
            <Textarea
              id="agent-hooks"
              value={hooks}
              onChange={(event) => setHooks(event.target.value)}
              placeholder={'{"PreToolUse":[...] }'}
              rows={10}
              className="min-h-64 max-h-[60vh] overflow-y-auto font-mono text-xs"
            />
            <FieldDescription>
              {t('agent.create.jsonObjectHelp')}
            </FieldDescription>
          </Field>
        </TabsContent>
      </Tabs>

      <div className="flex justify-end gap-2 border-t pt-4">
        <Button variant="outline" onClick={onCancel} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button onClick={() => void handleSave()} disabled={!canSave || busy}>
          {busy ? <Spinner data-icon="inline-start" /> : null}
          {agent ? t('agent.edit.save') : t('agent.create.save')}
        </Button>
      </div>

      <Dialog open={generationOpen} onOpenChange={setGenerationDialogOpen}>
        <DialogContent className="max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('agent.create.modelGenerate')}</DialogTitle>
            <DialogDescription>
              {t('agent.create.modelGenerate.description')}
            </DialogDescription>
          </DialogHeader>
          {generationError ? (
            <ManagementNotice
              tone="error"
              noticeKey={generationError}
              closeLabel={t('common.close')}
              onDismiss={() => setGenerationError(null)}
            >
              {generationError}
            </ManagementNotice>
          ) : null}
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="agent-generation-requirements">
                {t('agent.create.describeAgent')}
              </FieldLabel>
              <Textarea
                id="agent-generation-requirements"
                value={generationPrompt}
                onChange={(event) => setGenerationPrompt(event.target.value)}
                placeholder={t('agent.create.qwenPlaceholder')}
                rows={4}
              />
              <FieldDescription>{t('agent.create.qwenHint')}</FieldDescription>
            </Field>
            <Field>
              <GenerationFieldLabel
                htmlFor="agent-generated-description"
                label={t('agent.create.generatedDescription')}
                active={generatingFields.has('description')}
                disabled={!generationPrompt.trim()}
                onGenerate={() => void handleGenerate('description')}
                onCancel={() => cancelGeneration('description')}
                t={t}
              />
              <Textarea
                id="agent-generated-description"
                value={generatedDescription}
                onChange={(event) =>
                  setGeneratedDescription(event.target.value)
                }
                rows={3}
                readOnly={generatingFields.has('description')}
              />
            </Field>
            <Field>
              <GenerationFieldLabel
                htmlFor="agent-generated-prompt"
                label={t('agent.create.generatedSystemPrompt')}
                active={generatingFields.has('systemPrompt')}
                disabled={!generationPrompt.trim()}
                onGenerate={() => void handleGenerate('systemPrompt')}
                onCancel={() => cancelGeneration('systemPrompt')}
                t={t}
              />
              <Textarea
                id="agent-generated-prompt"
                value={generatedSystemPrompt}
                onChange={(event) =>
                  setGeneratedSystemPrompt(event.target.value)
                }
                rows={10}
                readOnly={generatingFields.has('systemPrompt')}
                className="min-h-64 max-h-64 overflow-y-auto"
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setGenerationDialogOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              onClick={useGeneratedDraft}
              disabled={
                generatingFields.size > 0 ||
                !generatedDescription.trim() ||
                !generatedSystemPrompt.trim()
              }
            >
              {t('agent.create.useGenerated')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// 【補足】生成ダイアログ内の各フィールドのラベル行。生成中はスピナーと「キャンセル」ボタン、
// それ以外は「生成」ボタンを表示する。
function GenerationFieldLabel({
  htmlFor,
  label,
  active,
  disabled,
  onGenerate,
  onCancel,
  t,
}: {
  htmlFor: string;
  label: string;
  active: boolean;
  disabled: boolean;
  onGenerate: () => void;
  onCancel: () => void;
  t: Translate;
}) {
  return (
    <div className="flex items-center gap-2">
      <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
      {active ? (
        <>
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Spinner className="size-3" />
            {t('agent.create.generatingPrompt')}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={onCancel}
          >
            {t('common.cancel')}
          </Button>
        </>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          disabled={disabled}
          onClick={onGenerate}
        >
          <SparklesIcon data-icon="inline-start" />
          {t('agent.create.generate')}
        </Button>
      )}
    </div>
  );
}

// 【補足】ツール選択 UI（許可ツール・禁止ツールの両方で再利用）。
//   - 種類（組み込み / MCP）を選び、MCP の場合はさらにサーバーを選ぶと、そのツール一覧がチェックボックスで表示される。
//   - 接続済みでなく、取得済みツールも無い MCP サーバーは選択不可。
//   - 下部に選択済みツールをチップ表示し、× で解除できる。selectedLabels はツール名 → 表示名
//     （組み込みは displayName、MCP は「サーバー名 / サーバー上のツール名」）の対応表。
// 選択状態は親が持ち（selection / onSelectionChange）、このコンポーネントは表示用の種類・サーバーだけを内部状態に持つ。
function ToolPicker({
  idPrefix,
  selection,
  onSelectionChange,
  builtInTools,
  mcpServers,
  mcpTools,
  t,
}: {
  idPrefix: string;
  selection: Set<string>;
  onSelectionChange: (selection: Set<string>) => void;
  builtInTools: Array<{
    name: string;
    displayName?: string;
    description?: string;
  }>;
  mcpServers: Array<{
    name: string;
    disabled: boolean;
    mcpStatus?: 'connected' | 'connecting' | 'disconnected';
  }>;
  mcpTools: Record<string, DaemonWorkspaceMcpToolStatus[]>;
  t: Translate;
}) {
  const [kind, setKind] = useState<'builtin' | 'mcp'>('builtin');
  const [serverName, setServerName] = useState('');
  const availableMcpServers = mcpServers.filter((server) => !server.disabled);
  const availableTools =
    kind === 'builtin' ? builtInTools : (mcpTools[serverName] ?? []);

  const selectedLabels = new Map<string, string>();
  for (const tool of builtInTools) {
    selectedLabels.set(tool.name, tool.displayName || tool.name);
  }
  for (const [currentServer, tools] of Object.entries(mcpTools)) {
    for (const tool of tools) {
      selectedLabels.set(
        tool.name,
        `${currentServer} / ${tool.serverToolName || tool.name}`,
      );
    }
  }

  return (
    <div className="grid gap-3 rounded-lg border p-4">
      <div
        className={`grid gap-3 ${
          kind === 'mcp'
            ? 'sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]'
            : 'sm:grid-cols-[minmax(0,1fr)]'
        }`}
      >
        <Select
          value={kind}
          onValueChange={(value) => {
            setKind(value as 'builtin' | 'mcp');
            setServerName('');
          }}
        >
          <SelectTrigger
            id={`${idPrefix}-kind`}
            className="w-full"
            aria-label={t('agent.create.tools.type')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="builtin">
              {t('agent.create.tools.builtin')}
            </SelectItem>
            <SelectItem value="mcp">{t('agent.create.tools.mcp')}</SelectItem>
          </SelectContent>
        </Select>

        {kind === 'mcp' ? (
          <Select value={serverName || undefined} onValueChange={setServerName}>
            <SelectTrigger
              id={`${idPrefix}-server`}
              className="w-full"
              aria-label={t('agent.create.tools.selectServer')}
            >
              <SelectValue placeholder={t('agent.create.tools.selectServer')} />
            </SelectTrigger>
            <SelectContent>
              {availableMcpServers.map((server) => (
                <SelectItem
                  key={server.name}
                  value={server.name}
                  disabled={
                    server.mcpStatus !== 'connected' &&
                    (mcpTools[server.name]?.length ?? 0) === 0
                  }
                >
                  {server.name}
                  {server.mcpStatus
                    ? ` · ${t(`mcp.status.${server.mcpStatus}`)}`
                    : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>

      <div className="max-h-64 overflow-y-auto rounded-md border">
        {availableTools.length > 0 ? (
          <TooltipProvider delayDuration={300}>
            <div className="divide-y">
              {availableTools.map((tool) => {
                // 【補足】availableTools は組み込みと MCP のツール型のユニオンなので、`as` で型アサーションして
                // それぞれの表示名プロパティを読む。
                const displayName =
                  kind === 'builtin'
                    ? (tool as { displayName?: string }).displayName ||
                      tool.name
                    : (tool as DaemonWorkspaceMcpToolStatus).serverToolName ||
                      tool.name;
                return (
                  <label
                    key={tool.name}
                    className="flex cursor-pointer items-start gap-3 px-3 py-2.5 hover:bg-accent/30"
                  >
                    <Checkbox
                      id={`${idPrefix}-${tool.name}`}
                      checked={selection.has(tool.name)}
                      onCheckedChange={(checked) =>
                        onSelectionChange(
                          toggleSelection(
                            selection,
                            tool.name,
                            checked === true,
                          ),
                        )
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {displayName}
                      </span>
                      {tool.description ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {tool.description}
                            </span>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm whitespace-normal">
                            {tool.description}
                          </TooltipContent>
                        </Tooltip>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </TooltipProvider>
        ) : (
          <div className="px-3 py-6 text-center text-sm text-muted-foreground">
            {t('agent.create.tools.empty')}
          </div>
        )}
      </div>

      {selection.size > 0 ? (
        <div className="flex flex-wrap gap-2">
          {[...selection].map((name) => (
            <span
              key={name}
              className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-1 text-sm"
              title={name}
            >
              <span className="truncate">
                {selectedLabels.get(name) || name}
              </span>
              <button
                type="button"
                className="rounded-sm text-muted-foreground hover:text-foreground"
                aria-label={t('agent.create.removeSelection', { name })}
                onClick={() =>
                  onSelectionChange(toggleSelection(selection, name, false))
                }
              >
                <XIcon className="size-3.5" />
              </button>
            </span>
          ))}
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          {t('agent.create.tools.noneSelected')}
        </div>
      )}
    </div>
  );
}

// 【補足】エージェントに持たせる MCP サーバーをチェックボックスで選択する UI。接続状態をバッジで表示する。
function McpServerPicker({
  selection,
  onSelectionChange,
  servers,
  t,
}: {
  selection: Set<string>;
  onSelectionChange: (selection: Set<string>) => void;
  servers: Array<{
    name: string;
    mcpStatus?: 'connected' | 'connecting' | 'disconnected';
  }>;
  t: Translate;
}) {
  return (
    <div className="max-h-64 overflow-y-auto rounded-lg border">
      {servers.length > 0 ? (
        <div className="divide-y">
          {servers.map((server) => (
            <label
              key={server.name}
              className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-accent/30"
            >
              <Checkbox
                id={`agent-mcp-server-${server.name}`}
                checked={selection.has(server.name)}
                onCheckedChange={(checked) =>
                  onSelectionChange(
                    toggleSelection(selection, server.name, checked === true),
                  )
                }
              />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {server.name}
              </span>
              {server.mcpStatus ? (
                <Badge
                  variant="secondary"
                  className={
                    server.mcpStatus === 'connected'
                      ? 'bg-[var(--success-bg)] text-[var(--success-color)]'
                      : undefined
                  }
                >
                  {t(`mcp.status.${server.mcpStatus}`)}
                </Badge>
              ) : null}
            </label>
          ))}
        </div>
      ) : (
        <div className="px-3 py-6 text-center text-sm text-muted-foreground">
          {t('agent.create.mcpServers.empty')}
        </div>
      )}
    </div>
  );
}

// 【補足】承認モードの表示名と説明文。'inherit' / 'bubble' はサブエージェント固有なので agent.approval.* の訳、
// それ以外はセッションの承認モード共通の訳（mode.*）を使う。
function approvalModeLabel(value: string, t: Translate): string {
  if (value === 'inherit' || value === 'bubble') {
    return t(`agent.approval.${value}`);
  }
  return t(`mode.listLabel.${value}`);
}

function approvalModeDescription(value: string, t: Translate): string {
  if (value === 'inherit' || value === 'bubble') {
    return t(`agent.approval.desc.${value}`);
  }
  return t(`mode.desc.${value}`);
}

// 【補足】スピナー付きの読み込み中表示と、エラーメッセージ表示の小さな部品。
function LoadingRow({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner />
      {label}
    </div>
  );
}

function ErrorRow({ error }: { error: Error | undefined }) {
  return <div className="text-sm text-destructive">{error?.message}</div>;
}
