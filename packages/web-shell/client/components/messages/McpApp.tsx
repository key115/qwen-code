// 【補足】このファイルの役割: MCP Apps（MCP サーバーがツール結果として返す HTML UI）をチャット内の
// カードとして sandbox 付き iframe で動かすホスト側実装。
// - iframe の中身はデーモンの `/mcp-app-sandbox`（packages/cli/src/serve/mcp-app-sandbox.ts）が配る
//   プロキシページで、親（このファイル）とは @modelcontextprotocol/ext-apps の AppBridge が postMessage
//   経由の JSON-RPC で通信する。
// - App からの要求（ツール呼び出し oncalltool、メッセージ送信 onmessage、モデルコンテキスト更新、
//   ファイルダウンロード、クリップボードコピー、カード状態の保存/読込）を、ここで検証してから実行する。
// - 「Generated UI」（Qwen Code 同梱の、モデルが生成する UI カード）は特別扱いで、状態保持・コピー/
//   ダウンロード等の追加機能が許可される。
// 主な利用元: components/messages/ToolGroup.tsx（McpApp / GeneratedUiFallback 等）、
// components/MessageList.tsx と generated-ui/revisions.ts（getMcpAppDisplay）、
// generated-ui/GeneratedUiRuntimeProvider.tsx（McpAppRuntime）。
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppBridge,
  PostMessageTransport,
  type McpUiStyles,
} from '@modelcontextprotocol/ext-apps/app-bridge';
import {
  McpAppHostContext,
  useMcpAppAdmission,
  isBuiltInGeneratedUi,
  isBundledGeneratedUi,
  McpAppMessagesContext,
  McpAppReadOnlyContext,
  McpAppSessionContext,
  McpAppToolsContext,
  McpAppModelContextContext,
  generatedUiContextTagId,
  McpAppGeneratedUiOwnerContext,
  McpAppVisibilityContext,
} from '../../mcpAppHostContext';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
import styles from './McpApp.module.css';
import {
  GeneratedUiSlot,
  useGeneratedUiRetention,
} from '../../generated-ui/GeneratedUiRuntimeProvider';
import { Button } from '../ui/button';
import type { GeneratedUiInstance } from '../../generated-ui/instance-store';
import {
  generatedUiCardId,
  VIEW_STATE_CAPABILITY,
  VIEW_STATE_LOAD,
  VIEW_STATE_SAVE,
  ViewStateCoordinator,
  type ViewStateStatus,
} from '../../generated-ui/view-state';
import {
  COPY_CAPABILITY,
  COPY_WRITE,
  copyRequestText,
  downloadRequestFile,
  startDownload,
  writeClipboard,
  type EffectStatus,
} from '../../generated-ui/effects';

// 【補足】AppBridge のメソッドの引数型・戻り値型を、Parameters / ReturnType / Awaited で取り出した別名。
// ライブラリが型を直接エクスポートしていないため、こうして借りてくる。
type SandboxResource = Parameters<AppBridge['sendSandboxResourceReady']>[0];
type AppToolResult = Parameters<AppBridge['sendToolResult']>[0];
type HostRequestResult = Awaited<
  ReturnType<NonNullable<AppBridge['fallbackRequestHandler']>>
>;

// 【補足】ツール結果に含まれる「MCP App を表示せよ」という表示指示。html が App 本体、toolResult /
// toolArguments が App に渡す元のツール結果と引数、fallbackText は表示できない場合の代替テキスト、
// csp / permissions はサンドボックスに課す制約。requiredFeature: 'generated-ui' は同梱 Generated UI の印。
export interface McpAppDisplay {
  type: 'mcp_app';
  requiredFeature?: 'generated-ui';
  serverName: string;
  resourceUri: string;
  html: string;
  toolResult: AppToolResult;
  toolArguments: Record<string, unknown>;
  fallbackText: string;
  csp?: SandboxResource['csp'];
  permissions?: SandboxResource['permissions'];
}

// 【補足】`value is ...` は型ガード（type guard）。true を返すと呼び出し側で value がその型に絞り込まれる。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】任意の値（ツール結果の display 等）が McpAppDisplay の形をしているか実行時に検査し、
// そうなら型付きで返す。不正なら undefined（JSON 由来なので型を信用せず検査する）。
export function getMcpAppDisplay(value: unknown): McpAppDisplay | undefined {
  if (!isRecord(value) || value['type'] !== 'mcp_app') return undefined;
  if (
    typeof value['serverName'] !== 'string' ||
    typeof value['resourceUri'] !== 'string' ||
    typeof value['html'] !== 'string' ||
    typeof value['fallbackText'] !== 'string' ||
    !isRecord(value['toolResult']) ||
    !isRecord(value['toolArguments'])
  ) {
    return undefined;
  }
  return value as unknown as McpAppDisplay;
}

// Must stay under Node's default 16 KiB HTTP request-line limit.
// Node の既定の HTTP リクエスト行上限（16 KiB）を下回らなければならない。
const MAX_SANDBOX_QUERY_LENGTH = 8192;

// 【補足】ホスト名がループバック（localhost / [::1] / 127.x.x.x）か。
function isLoopbackHostname(hostname: string): boolean {
  const octets = hostname.split('.');
  const isIpv4Loopback =
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.slice(1).every((octet) => {
      if (!/^\d+$/.test(octet)) return false;
      const value = Number(octet);
      return value >= 0 && value <= 255;
    });
  return hostname === 'localhost' || hostname === '[::1]' || isIpv4Loopback;
}

// 【補足】同じループバックでも別名（127.0.0.1 / [::1] → localhost）にすれば別オリジンになる。
// ホストとサンドボックスのオリジンが一致してしまう場合に、オリジンを分けるために使う。
function loopbackCrossOriginHostname(hostname: string): string | undefined {
  if (hostname === '127.0.0.1' || hostname === '[::1]') return 'localhost';
  return undefined;
}

// 【補足】iframe に読み込むサンドボックス URL（<デーモン>/mcp-app-sandbox?hostOrigin=...）を決める。
// - ホスト/デーモンが http(s) 以外、または URL に認証情報（user:pass@）を含むなら undefined（表示しない）。
// - ホストが https、またはどちらかがループバックでない場合は data モード（mode=data）を使う。
//   通常モードは `<uuid>.localhost` への別ポート誘導でオリジンを分離するため、ローカル環境でしか成立しない。
// - 通常モードでオリジンが Web Shell と一致する場合は、別名ホストに変えて別オリジンにする
//   （同一オリジンだと sandbox の allow-same-origin により App が親にアクセスできてしまうため）。
// `dataMode ||= ...` は「dataMode が偽なら右辺を代入」する論理代入演算子。
export function resolveMcpAppSandboxUrl(
  daemonBaseUrl: string,
  hostUrl: string,
  dataMode = false,
): string | undefined {
  try {
    const host = new URL(hostUrl);
    const sandbox = new URL(daemonBaseUrl, host);
    if (
      !['http:', 'https:'].includes(host.protocol) ||
      !['http:', 'https:'].includes(sandbox.protocol) ||
      sandbox.username ||
      sandbox.password
    )
      return undefined;
    dataMode ||=
      host.protocol === 'https:' ||
      !isLoopbackHostname(host.hostname) ||
      !isLoopbackHostname(sandbox.hostname);
    if (!dataMode) {
      // The dedicated HTTP listener uses localhost, including for IPv6 binds.
      // 専用の HTTP リスナーは、IPv6 でバインドしている場合も含め localhost を使う。
      if (sandbox.hostname === '[::1]') sandbox.hostname = 'localhost';
      if (sandbox.origin === host.origin) {
        const alias = loopbackCrossOriginHostname(sandbox.hostname);
        if (alias) sandbox.hostname = alias;
      }
    }
    sandbox.pathname = `${sandbox.pathname.replace(/\/$/, '')}/mcp-app-sandbox`;
    sandbox.search = '';
    sandbox.hash = '';
    sandbox.searchParams.set('hostOrigin', host.origin);
    if (dataMode) sandbox.searchParams.set('mode', 'data');
    return sandbox.toString();
  } catch {
    return undefined;
  }
}

// 【補足】App が要求する CSP を `csp` クエリとしてサンドボックス URL に付ける。長すぎて上限を超える場合は
// 付けずに元の URL を返す（その場合サーバー側の既定の CSP が使われると思われる【推測】）。
export function applySandboxCspQuery(
  sandboxUrl: string,
  cspJson: string,
): string {
  if (!cspJson) return sandboxUrl;
  const url = new URL(sandboxUrl);
  url.searchParams.set('csp', cspJson);
  return url.search.length <= MAX_SANDBOX_QUERY_LENGTH
    ? url.toString()
    : sandboxUrl;
}

// Cards grow with their content up to this height, then scroll inside.
// カードは内容に合わせてこの高さまで伸び、それを超えると内部でスクロールする。
const MAX_APP_HEIGHT = 960;
// The built-in card sizes its view to the content, so it gets one page-level
// scroll instead of a nested scroll area inside the transcript.
// 同梱カードはビューを内容に合わせてサイズ調整するため、トランスクリプト内に入れ子のスクロール領域を
// 作るのではなく、ページ全体のスクロール 1 つで済むようにする。
const MAX_GENERATED_UI_HEIGHT = 4000;

// Standard MCP App style variables resolved from the Web Shell tokens the
// card itself sees, so Apps can match the current theme instead of the
// operating system's color scheme. Secondary text uses the token that keeps
// readable contrast in each theme.
//
// 日本語
// カード自身が見ている Web Shell のデザイントークンから解決した、MCP App 標準のスタイル変数。
// これにより App は OS の配色ではなく現在のテーマに合わせられる。補助テキストには、各テーマで
// 読みやすいコントラストを保つトークンを使う。
// 【補足】tokens は「MCP App 側の変数名 → Web Shell の CSS 変数名」の対応表。getComputedStyle で
// 実際の値を読み、値のあるものだけを返す。
function hostStyleVariables(
  element: Element | null,
  theme: ReturnType<typeof useTheme>,
): Record<string, string> | undefined {
  if (!element || typeof getComputedStyle !== 'function') return undefined;
  const computed = getComputedStyle(element);
  const tokens: Record<string, string> = {
    '--color-background-primary': '--background',
    '--color-background-secondary': '--muted',
    '--color-background-inverse': '--primary',
    '--color-text-primary': '--foreground',
    '--color-text-secondary':
      theme === 'light' ? '--secondary-foreground' : '--muted-foreground',
    '--color-text-inverse': '--primary-foreground',
    '--color-text-danger': '--destructive',
    '--color-border-primary': '--border',
    '--color-border-secondary': '--input',
    '--color-ring-primary': '--ring',
    '--font-sans': '--font-sans',
    '--border-radius-md': '--radius',
  };
  const variables: Record<string, string> = {};
  for (const [name, token] of Object.entries(tokens)) {
    const value = computed.getPropertyValue(token).trim();
    if (value) variables[name] = value;
  }
  return Object.keys(variables).length ? variables : undefined;
}

// 【補足】AppBridge 経由で App に渡す「ホストコンテキスト」（テーマ・言語・スタイル・表示モード・
// 最大高さ）を組み立てる。`as const` は文字列をリテラル型（'web' など）として扱わせる指定。
function mcpAppHostContext(
  maxHeight: number,
  theme: ReturnType<typeof useTheme>,
  locale: string,
  variables?: Record<string, string>,
) {
  return {
    theme,
    locale,
    // Hosts may send any subset of the standard variables.
    // ホストは標準変数の任意の部分集合を送ってよい。
    ...(variables
      ? {
          styles: {
            variables: variables as Partial<McpUiStyles> as McpUiStyles,
          },
        }
      : {}),
    platform: 'web' as const,
    displayMode: 'inline' as const,
    availableDisplayModes: ['inline' as const],
    containerDimensions: { maxHeight },
  };
}

// Share the limit across cards so App requests leave HTTP/1.1 connections for
// session events and approval requests. Hold the slot until the request settles.
// 上限をカード間で共有し、App からのリクエストが HTTP/1.1 の接続をセッションイベントや承認リクエスト用に
// 残しておけるようにする。リクエストが決着するまで枠（slot）を保持する。
// 【補足】ブラウザは同一ホストへの HTTP/1.1 同時接続数を 6 程度に制限するため、App のツール呼び出しを
// 全カード合計で同時 2 件に抑える簡易セマフォ。モジュールレベル変数なので全カードで共有される。
let activeAppToolCalls = 0;
const waitingAppToolCalls = new Set<() => void>();

// 【補足】枠を 1 つ確保する。空きがあれば即座に、無ければ待ち行列に入れて解放時に順に起動する。
// 戻り値の Promise は「解放関数」で解決される。待機中に signal が中断（abort）されたら待ち行列から
// 外して reject する。
function acquireAppToolSlot(signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      waitingAppToolCalls.delete(start);
      reject(signal.reason);
    };
    const start = () => {
      signal.removeEventListener('abort', cancel);
      activeAppToolCalls += 1;
      resolve(() => {
        activeAppToolCalls -= 1;
        const next = waitingAppToolCalls.values().next().value;
        if (next) {
          waitingAppToolCalls.delete(next);
          next();
        }
      });
    };
    if (signal.aborted) reject(signal.reason);
    else if (activeAppToolCalls < 2) start();
    else {
      waitingAppToolCalls.add(start);
      signal.addEventListener('abort', cancel, { once: true });
    }
  });
}

// The readable title and summary a Generated UI result carries; the raw
// fallback text also contains its structured JSON for the model.
// Generated UI の結果が持つ、人が読めるタイトルと要約。生の代替テキストにはモデル向けの構造化 JSON も
// 含まれているため、こちらを優先して表示する。
function generatedUiSummary(
  display: McpAppDisplay,
): { title: string; summary: string } | undefined {
  const structured = display.toolResult['structuredContent'];
  if (!structured || typeof structured !== 'object') return undefined;
  const { title, summary } = structured as Record<string, unknown>;
  return typeof title === 'string' && typeof summary === 'string'
    ? { title, summary }
    : undefined;
}

/** The saved title and summary of a Generated UI card, as readable text. （Generated UI カードの保存済みタイトルと要約を、読めるテキストとして表示する） */
export function GeneratedUiSummary({ display }: { display: McpAppDisplay }) {
  const readable = generatedUiSummary(display);
  return readable ? (
    <>
      <div className={styles.fallbackTitle}>{readable.title}</div>
      <div className={styles.fallbackSummary}>{readable.summary}</div>
    </>
  ) : (
    <div>{display.fallbackText}</div>
  );
}

// 【補足】Generated UI を実行できない場合の代替表示（要約 + 「利用できません」の注記）。
export function GeneratedUiFallback({ display }: { display: McpAppDisplay }) {
  const { t } = useI18n();
  return (
    <div className={styles.fallback}>
      <GeneratedUiSummary display={display} />
      <div className={styles.fallbackNote}>
        {t('mcpApp.generatedUi.unavailable')}
      </div>
    </div>
  );
}

/** A card a later version replaced: readable, but nothing runs for it. （新しい版に置き換えられたカード。読めるが、何も実行されない） */
export function GeneratedUiReplaced({
  display,
  replacedBy,
  onLocate,
}: {
  display: McpAppDisplay;
  /** The tool call id of the card that replaced this one. （このカードを置き換えたカードのツール呼び出し ID） */
  replacedBy: string;
  onLocate?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.fallback} data-generated-ui-replaced-by={replacedBy}>
      <GeneratedUiSummary display={display} />
      <div className={styles.replacedNote}>
        <span>{t('mcpApp.generatedUi.replaced')}</span>
        {onLocate && (
          <Button variant="ghost" size="sm" onClick={onLocate}>
            {t('mcpApp.generatedUi.goToNewer')}
          </Button>
        )}
      </div>
    </div>
  );
}

// 【補足】MCP App カードの入口。表示方法を次の順に決める。
// 1. 読み取り専用（共有トランスクリプト等）→ 要約/代替テキストのみ。
// 2. 同梱 Generated UI で、保持機構（retention）があり、所有者のセッションと一致 → GeneratedUiSlot
//    （GeneratedUiRuntimeProvider が iframe を保持・使い回す仕組み）。画面が非表示なら代替表示。
// 3. それ以外は、許可（admission）されていれば McpAppRuntime で直接実行、されていなければ代替表示。
// `import.meta.env.MODE` は Vite のビルドモード。'transcript' はトランスクリプト（静的書き出し）用ビルド。
export function McpApp({
  display,
  toolId,
  visible = true,
}: {
  display: McpAppDisplay;
  toolId?: string;
  visible?: boolean;
}) {
  const allowed = useMcpAppAdmission(display);
  const retention = useGeneratedUiRetention();
  const owner = useContext(McpAppGeneratedUiOwnerContext)?.source;
  const sessionId = useContext(McpAppSessionContext);
  const surfaceVisible = useContext(McpAppVisibilityContext);
  const readOnly = useContext(McpAppReadOnlyContext);
  if (readOnly) {
    return (
      <div className={styles.fallback}>
        {isBundledGeneratedUi(display) ? (
          <GeneratedUiSummary display={display} />
        ) : (
          display.fallbackText
        )}
      </div>
    );
  }
  if (
    import.meta.env.MODE !== 'transcript' &&
    allowed &&
    retention &&
    toolId &&
    isBuiltInGeneratedUi(display) &&
    owner?.eventEpoch &&
    owner.sessionId === sessionId
  )
    return surfaceVisible ? (
      <GeneratedUiSlot display={display} toolId={toolId} visible={visible} />
    ) : (
      <GeneratedUiFallback display={display} />
    );
  return allowed ? (
    <McpAppRuntime display={display} />
  ) : (
    <GeneratedUiFallback display={display} />
  );
}

// 【補足】MCP App を実際に iframe で動かすコンポーネント。retained は GeneratedUiRuntimeProvider が
// 保持中のインスタンスから渡す制御（中断シグナル・可視性・リセット等）。
// 大まかな流れ（下の useEffect）:
//   1. AppBridge を生成し、許可する機能（capabilities）を宣言、各種ハンドラを登録。
//   2. PostMessageTransport で iframe と接続後、iframe.src にサンドボックス URL を設定。
//   3. onsandboxready → HTML リソースを送信、oninitialized → ツール引数・結果を送信して表示開始。
//   4. タイムアウト（準備 10 秒 → 通常モードなら data モードで再試行、初期化 30 秒）で失敗扱い。
//   5. クリーンアップで ハンドラ解除・中断・teardownResource・iframe の src 除去。
export function McpAppRuntime({
  display,
  retained,
}: {
  display: McpAppDisplay;
  retained?: GeneratedUiInstance['runtime'];
}) {
  const { t, language } = useI18n();
  const builtInGeneratedUi = isBundledGeneratedUi(display);
  const maxHeight = builtInGeneratedUi
    ? MAX_GENERATED_UI_HEIGHT
    : MAX_APP_HEIGHT;
  const daemonBaseUrl = useContext(McpAppHostContext);
  const sessionId = useContext(McpAppSessionContext);
  const tools = useContext(McpAppToolsContext);
  const messages = useContext(McpAppMessagesContext);
  const modelContext = useContext(McpAppModelContextContext);
  const modelContextRef = useRef(modelContext);
  modelContextRef.current = modelContext;
  // 【補足】Context から得た各ホスト機能は、現在のセッション ID と一致する場合だけ使う
  // （別セッションに App からのメッセージやツール呼び出しが流れないようにするため）。
  const messageHost =
    sessionId && messages?.sessionId === sessionId ? messages : undefined;
  const requestMessage =
    import.meta.env.MODE === 'transcript'
      ? undefined
      : messageHost?.requestMessage;
  const callTool =
    sessionId && tools?.sessionId === sessionId ? tools.callTool : undefined;
  // Only the bundled card keeps state, under the id its server minted.
  // 状態を保持するのは同梱カードだけで、そのサーバーが発行した ID の下に保存する。
  const cardId =
    builtInGeneratedUi && import.meta.env.MODE !== 'transcript'
      ? generatedUiCardId(display.toolResult)
      : undefined;
  const viewStateHost =
    cardId && sessionId && tools?.sessionId === sessionId
      ? tools.viewState
      : undefined;
  const viewStateRef = useRef<ViewStateCoordinator | undefined>(undefined);
  const [viewStateStatus, setViewStateStatus] = useState<ViewStateStatus>();
  // A click's copy or download, performed here rather than by the card. The
  // count makes a repeated outcome a new observation.
  // クリックによるコピーやダウンロードは、カードではなくここ（ホスト）で実行する。カウントにより、
  // 同じ結果が繰り返されても新しい観測として扱われる。
  const effectsAllowed =
    builtInGeneratedUi && import.meta.env.MODE !== 'transcript';
  const [effectOutcome, setEffectOutcome] = useState<{
    status: EffectStatus;
    count: number;
    filename?: string;
  }>();
  const effectCountRef = useRef(0);
  // Text the browser refused to copy, kept for the bar's own Copy button.
  // ブラウザがコピーを拒否したテキスト。バーに出す専用の「コピー」ボタン用に保持する。
  const pendingCopyRef = useRef<string | undefined>(undefined);
  const retryCopyRef = useRef<(() => void) | undefined>(undefined);
  const reportEffect = (status: EffectStatus, filename?: string) =>
    setEffectOutcome({ status, count: ++effectCountRef.current, filename });
  const reportEffectRef = useRef(reportEffect);
  reportEffectRef.current = reportEffect;
  const theme = useTheme();
  const languageRef = useRef(language);
  languageRef.current = language;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const bridgeRef = useRef<AppBridge | null>(null);
  // 【補足】mountGenerationRef: useEffect の実行ごとに増やす世代番号。古い実行の後始末が新しい iframe を
  // 壊さないよう照合に使う。displayRef / themeRef などの ref は、useEffect の依存に入れずに最新値を読むため。
  const mountGenerationRef = useRef(0);
  const displayRef = useRef(display);
  const themeRef = useRef(theme);
  displayRef.current = display;
  themeRef.current = theme;
  const [height, setHeight] = useState(260);
  // Hidden until the App initializes, so a sandbox origin that is still
  // unreachable (for example a forwarded port) never shows a browser error page.
  // App が初期化されるまで隠しておく。サンドボックスのオリジンにまだ到達できない場合（例: ポート転送）でも、
  // ブラウザのエラーページが見えないようにするため。
  const [appReady, setAppReady] = useState(false);
  const [error, setError] = useState<string>();
  // 【補足】通常モードのサンドボックスが 10 秒以内に応答しなければ true にして data モードで再試行する。
  const [dataSandbox, setDataSandbox] = useState(false);
  const cspKey = display.csp ? JSON.stringify(display.csp) : '';
  const toolArgumentsKey = JSON.stringify(display.toolArguments);
  const toolResultKey = JSON.stringify(display.toolResult);
  const sandboxUrl = useMemo(() => {
    if (!daemonBaseUrl || typeof window === 'undefined') return undefined;
    const resolved = resolveMcpAppSandboxUrl(
      daemonBaseUrl,
      window.location.href,
      dataSandbox,
    );
    if (!resolved) return undefined;
    return applySandboxCspQuery(resolved, cspKey);
  }, [daemonBaseUrl, cspKey, dataSandbox]);

  // 【補足】App 1 回分のライフサイクルを管理するメインの effect。依存（URL・表示内容・ホスト機能）が
  // 変わるたびに、古いブリッジを片付けて作り直す。active はこの実行がまだ有効かを示すフラグ。
  useEffect(() => {
    setError(undefined);
    setAppReady(false);
    setViewStateStatus(undefined);
    setEffectOutcome(undefined);
    pendingCopyRef.current = undefined;
    viewStateRef.current = undefined;
    const iframe = iframeRef.current;
    if (!iframe || !sandboxUrl) return;
    const generation = ++mountGenerationRef.current;
    let initialized = false;
    let active = true;
    let ready = false;
    const current = displayRef.current;
    const viewState =
      import.meta.env.MODE !== 'transcript' &&
      viewStateHost &&
      cardId &&
      sessionId
        ? new ViewStateCoordinator(
            { sessionId, ...viewStateHost },
            cardId,
            (status) => {
              if (active) setViewStateStatus(status);
            },
          )
        : undefined;
    viewStateRef.current = viewState;
    // 【補足】第 3 引数はホストが App に提供する機能の宣言。条件付きスプレッド `...(cond ? {...} : {})` で、
    // 使える機能だけを含める（serverTools=ツール呼び出し、message=メッセージ送信、updateModelContext=
    // モデルへの文脈追加、downloadFile、experimental=独自拡張（状態保存・コピー）、sandbox=CSP）。
    const bridge = new AppBridge(
      null,
      { name: 'qwen-code-web-shell', version: '0.0.1' },
      {
        ...(callTool ? { serverTools: {} } : {}),
        ...(requestMessage ? { message: { text: {} } } : {}),
        // Only the built-in card attaches its values to the next message.
        // 次のメッセージに値を添付できるのは同梱カードだけ。
        ...(builtInGeneratedUi && requestMessage
          ? { updateModelContext: { text: {} } }
          : {}),
        ...(effectsAllowed ? { downloadFile: {} } : {}),
        ...(viewState || effectsAllowed
          ? {
              experimental: {
                ...(viewState ? { [VIEW_STATE_CAPABILITY]: {} } : {}),
                ...(effectsAllowed ? { [COPY_CAPABILITY]: {} } : {}),
              },
            }
          : {}),
        sandbox: {
          ...(current.csp ? { csp: current.csp } : {}),
        },
      },
      {
        hostContext: mcpAppHostContext(
          maxHeight,
          themeRef.current,
          languageRef.current,
          hostStyleVariables(cardRef.current, themeRef.current),
        ),
      },
    );
    bridgeRef.current = bridge;
    const appAbort = new AbortController();
    let messagePending = false;
    // 【補足】App からの「ユーザーメッセージを送信」要求。App 側を信用せず、ここで検証する:
    // 中断済み・送信中・role が user 以外・テキスト 1 ブロック以外・空白のみ・16 KiB（文字数/バイト数）超は
    // エラーで拒否。同時に 1 件しか送れない（messagePending）。AbortSignal.any で、要求自体・この effect・
    // 保持インスタンスのいずれかの中断で中断されるシグナルを作る。
    if (requestMessage) {
      bridge.onmessage = async (params, extra) => {
        const signal = AbortSignal.any([
          extra.signal,
          appAbort.signal,
          ...(retained ? [retained.getSignal()] : []),
        ]);
        const content = params.content;
        if (
          signal.aborted ||
          messagePending ||
          params.role !== 'user' ||
          content.length !== 1 ||
          content[0]?.type !== 'text' ||
          content[0].text.length > 16 * 1024 ||
          !content[0].text.trim() ||
          new TextEncoder().encode(content[0].text).byteLength > 16 * 1024
        ) {
          return { isError: true };
        }
        messagePending = true;
        try {
          return await requestMessage({
            serverName: current.serverName,
            resourceUri: current.resourceUri,
            ...(isBundledGeneratedUi(current)
              ? { requiredFeature: 'generated-ui' as const }
              : {}),
            text: content[0].text,
            signal,
          });
        } catch {
          return { isError: true };
        } finally {
          messagePending = false;
        }
      };
    }
    // 【補足】同梱カードが「次のメッセージに添える文脈」を更新する要求。カードがまだ有効・セッション一致・
    // 可視・documentId があり・テキストが 16 KiB 以内のときだけ、ホストの modelContext に添付する。
    if (builtInGeneratedUi && requestMessage) {
      bridge.onupdatemodelcontext = async (params) => {
        const host = modelContextRef.current;
        const shown = displayRef.current;
        const structured = shown.toolResult['structuredContent'];
        const id =
          structured && typeof structured === 'object'
            ? (structured as Record<string, unknown>)['documentId']
            : undefined;
        const text = (params.content ?? [])
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n\n');
        if (
          active &&
          host &&
          host.sessionId === sessionId &&
          (!retained || retained.isVisible()) &&
          typeof id === 'string' &&
          text.trim() &&
          text.length <= 16 * 1024
        ) {
          host.attach({
            id: generatedUiContextTagId(id),
            title: generatedUiSummary(shown)?.title ?? '',
            text,
          });
        }
        return {};
      };
    }
    // One effect at a time, only for a card the user can see; the request is
    // validated here whatever the App checked.
    // 副作用（コピー・ダウンロード）は一度に 1 つだけ、かつユーザーが見ているカードに対してのみ許可する。
    // App がどう検査したかに関わらず、リクエストはここで検証する。
    let effectBusy = false;
    const admitEffect = () =>
      active && !effectBusy && (!retained || retained.isVisible());
    const report = (status: EffectStatus, filename?: string) => {
      if (active) reportEffectRef.current(status, filename);
    };
    // 【補足】クリップボードへの書き込み。ブラウザがユーザー操作なしのコピーを拒否した場合は
    // 'copy-pending' としてテキストを保持し、バーの「コピー」ボタンで再試行させる。
    const copy = async (text: string, retry = false) => {
      effectBusy = true;
      try {
        const copied = await writeClipboard(text);
        if (!active || (retry && pendingCopyRef.current !== text)) return;
        pendingCopyRef.current = copied ? undefined : text;
        report(copied ? 'copied' : 'copy-pending');
      } finally {
        effectBusy = false;
      }
    };
    if (effectsAllowed) {
      retryCopyRef.current = () => {
        const text = pendingCopyRef.current;
        if (text !== undefined && admitEffect()) void copy(text, true);
      };
      bridge.ondownloadfile = async (params) => {
        const file = admitEffect() ? downloadRequestFile(params) : undefined;
        if (!effectBusy) pendingCopyRef.current = undefined;
        if (!file) {
          report('refused');
          return { isError: true };
        }
        try {
          startDownload(file);
        } catch {
          report('refused');
          return { isError: true };
        }
        report('downloaded', file.filename);
        return {};
      };
    }
    if (viewState || effectsAllowed) {
      // The App names no card: the host answers for the one it mounted.
      // App はカードを指定しない。ホストは自分がマウントしたカードについて応答する。
      // 【補足】ライブラリが知らない独自メソッド（コピー、状態の読込/保存）は fallbackRequestHandler に届く。
      bridge.fallbackRequestHandler = async (request, extra) => {
        if (!active) throw new Error('The card was unmounted.');
        if (effectsAllowed && request.method === COPY_WRITE) {
          const text = admitEffect()
            ? copyRequestText(request.params)
            : undefined;
          if (!effectBusy) pendingCopyRef.current = undefined;
          if (text === undefined) {
            report('refused');
            throw new Error('The copy was refused.');
          }
          await copy(text);
          return {} as HostRequestResult;
        }
        if (!viewState)
          throw new Error(`Unsupported request: ${request.method}`);
        if (request.method === VIEW_STATE_LOAD)
          return {
            value: await viewState.load(extra?.signal),
          } as HostRequestResult;
        if (request.method === VIEW_STATE_SAVE) {
          viewState.save((request.params as { value?: unknown })?.value);
          return {} as HostRequestResult;
        }
        throw new Error(`Unsupported request: ${request.method}`);
      };
    }
    // 【補足】App からの MCP ツール呼び出し。progressToken があれば 30 秒ごとに進捗通知（ハートビート）を
    // 送り、App 側のタイムアウトを防ぐ。同時実行数は acquireAppToolSlot() で制限し、finally で必ず
    // 枠の解放とハートビート停止を行う。
    if (callTool) {
      bridge.oncalltool = async (params, extra) => {
        const signal = AbortSignal.any([
          extra.signal,
          appAbort.signal,
          ...(retained ? [retained.getSignal()] : []),
        ]);
        let progress = 0;
        const progressToken = params._meta?.progressToken;
        // ext-apps omits the base MCP progress notification from its union.
        // ext-apps は基本の MCP 進捗通知をユニオン型から省いているため、型を差し替えて送る。
        const sendProgress =
          extra.sendNotification as unknown as (notification: {
            method: 'notifications/progress';
            params: { progressToken: string | number; progress: number };
          }) => Promise<void>;
        const heartbeat =
          signal.aborted ||
          (typeof progressToken !== 'string' &&
            typeof progressToken !== 'number')
            ? undefined
            : setInterval(() => {
                void sendProgress({
                  method: 'notifications/progress',
                  params: { progressToken, progress: ++progress },
                }).catch(() => {});
              }, 30_000);
        const stopHeartbeat = () => clearInterval(heartbeat);
        signal.addEventListener('abort', stopHeartbeat, { once: true });
        let releaseSlot: (() => void) | undefined;
        try {
          releaseSlot = await acquireAppToolSlot(signal);
          signal.throwIfAborted();
          const result = await callTool(
            {
              serverName: current.serverName,
              resourceUri: current.resourceUri,
              name: params.name,
              arguments: params.arguments ?? {},
            },
            signal,
          );
          return result as AppToolResult;
        } finally {
          releaseSlot?.();
          stopHeartbeat();
          signal.removeEventListener('abort', stopHeartbeat);
        }
      };
    }

    // 【補足】初期化失敗時の後始末。ハンドラ解除・中断・iframe の src 除去・ブリッジを閉じてエラー表示にする。
    // 世代が変わっていれば（既に次の実行に移っていれば）何もしない。
    const failInitialization = () => {
      if (!active || mountGenerationRef.current !== generation) return;
      active = false;
      clearTimeout(readyTimeout);
      bridge.oncalltool = undefined;
      bridge.onmessage = undefined;
      bridge.fallbackRequestHandler = undefined;
      bridge.ondownloadfile = undefined;
      appAbort.abort();
      iframe.removeAttribute('src');
      bridgeRef.current = null;
      void bridge.close().catch(() => {});
      setError('sandbox-load-failed');
    };
    // 【補足】サンドボックスが 10 秒以内に準備完了しなければ、通常モードなら data モードに切り替えて
    // （dataSandbox → sandboxUrl が変わり effect が再実行される）再試行し、既に data モードなら失敗とする。
    let readyTimeout = setTimeout(() => {
      if (!active) return;
      if (new URL(sandboxUrl).searchParams.get('mode') !== 'data') {
        setDataSandbox(true);
      } else failInitialization();
    }, 10_000);
    bridge.onsandboxready = () => {
      if (!active || ready) return;
      ready = true;
      clearTimeout(readyTimeout);
      readyTimeout = setTimeout(() => {
        if (active && !initialized) failInitialization();
      }, 30_000);
      const resource = displayRef.current;
      void bridge
        .sendSandboxResourceReady({
          html: resource.html,
          ...(resource.csp ? { csp: resource.csp } : {}),
        })
        .catch(failInitialization);
    };
    bridge.oninitialized = () => {
      if (!active) return;
      initialized = true;
      setAppReady(true);
      clearTimeout(readyTimeout);
      const resource = displayRef.current;
      void bridge
        .sendToolInput({ arguments: resource.toolArguments })
        .then(() => {
          if (active) return bridge.sendToolResult(resource.toolResult);
        })
        .catch(failInitialization);
    };
    // 【補足】App が報告した高さを、120px 〜 maxHeight の範囲に丸めて iframe に反映する。
    bridge.onsizechange = ({ height: requestedHeight, width }) => {
      if (
        typeof requestedHeight === 'number' &&
        Number.isFinite(requestedHeight) &&
        // While the page reflows the App can briefly lay out at zero width
        // and report a height thousands of pixels tall; ignore that report.
        // ページの再レイアウト中、App が一瞬幅 0 でレイアウトされ、数千ピクセルの高さを報告することが
        // ある。その報告は無視する。
        width !== 0 &&
        (!retained || (retained.isVisible() && requestedHeight > 0))
      ) {
        setHeight(
          Math.min(maxHeight, Math.max(120, Math.ceil(requestedHeight))),
        );
      }
    };

    // 【補足】先にブリッジを接続してから iframe.src を設定する（最初のメッセージを取りこぼさないため）。
    void bridge
      .connect(
        new PostMessageTransport(
          iframe.contentWindow ?? undefined,
          iframe.contentWindow!,
        ),
      )
      .then(() => {
        if (active) iframe.src = sandboxUrl;
      })
      .catch(failInitialization);

    // 【補足】クリーンアップ。初期化済みなら App に teardownResource を送り（最大 500ms 待つ）、
    // その後 iframe を空にしてブリッジを閉じる。
    return () => {
      active = false;
      clearTimeout(readyTimeout);
      bridge.oncalltool = undefined;
      bridge.onmessage = undefined;
      bridge.fallbackRequestHandler = undefined;
      bridge.ondownloadfile = undefined;
      retryCopyRef.current = undefined;
      pendingCopyRef.current = undefined;
      appAbort.abort();
      bridgeRef.current = null;
      const unload = () => {
        // Compare against later effect runs so a superseded teardown
        // does not blank the iframe the next mount already owns.
        // 後続の effect 実行と比較し、置き換えられた後始末が、次のマウントが既に所有している
        // iframe を空にしないようにする。
        // eslint-disable-next-line react-hooks/exhaustive-deps -- live generation, not a stale copy
        if (mountGenerationRef.current === generation) {
          iframe.removeAttribute('src');
        }
        void bridge.close().catch(() => {});
      };
      if (initialized) {
        void bridge
          .teardownResource({}, { timeout: 500 })
          .catch(() => {})
          .finally(unload);
        return;
      }
      unload();
    };
  }, [
    sandboxUrl,
    dataSandbox,
    callTool,
    requestMessage,
    sessionId,
    display.serverName,
    display.resourceUri,
    display.html,
    builtInGeneratedUi,
    cspKey,
    toolArgumentsKey,
    toolResultKey,
    retained,
    maxHeight,
    cardId,
    viewStateHost,
    effectsAllowed,
  ]);

  // 【補足】テーマ・言語の変更は App を作り直さず、ホストコンテキストの更新だけを送る。
  useEffect(() => {
    bridgeRef.current?.setHostContext(
      mcpAppHostContext(
        maxHeight,
        theme,
        language,
        hostStyleVariables(cardRef.current, theme),
      ),
    );
  }, [theme, language, maxHeight]);

  if (!display.html || !sandboxUrl) {
    return <div className={styles.fallback}>{display.fallbackText}</div>;
  }

  // 【補足】描画。同梱カードは MCP の枠（ヘッダー）を出さず、状態保存・コピー/ダウンロード結果・
  // リセットボタンを並べる控えめなバーだけを出す。
  // 通常の MCP App はサーバー名入りのヘッダーを出す。iframe の sandbox 属性で、スクリプト・フォームを
  // 許可しつつ、オリジン分離はサンドボックス URL 側（別オリジン / data URL）で担保する。
  return (
    <div ref={cardRef} className={styles.card} data-testid="mcp-app">
      {builtInGeneratedUi ? (
        // No MCP framing: one quiet row for the host's own reset action and
        // its save, copy and download outcomes, which the generated content
        // cannot imitate.
        // MCP の枠は出さない。ホスト自身のリセット操作と、保存・コピー・ダウンロードの結果を示す
        // 控えめな 1 行だけを出す（生成されたコンテンツはこれを偽装できない）。
        import.meta.env.MODE !== 'transcript' &&
        (retained || viewStateStatus || effectOutcome) && (
          <div className={styles.builtInBar}>
            <span>
              {retained?.reopened ? t('mcpApp.generatedUi.reopenNotice') : ''}
            </span>
            {viewStateStatus && (
              <span
                role="status"
                className={styles.saveStatus}
                data-generated-ui-save={viewStateStatus}
              >
                {t(`mcpApp.generatedUi.state.${viewStateStatus}`)}
              </span>
            )}
            {effectOutcome && (
              <span
                role="status"
                className={styles.saveStatus}
                data-generated-ui-effect={effectOutcome.status}
                data-generated-ui-effect-count={effectOutcome.count}
              >
                {t(`mcpApp.generatedUi.effect.${effectOutcome.status}`, {
                  name: effectOutcome.filename ?? '',
                })}
              </span>
            )}
            {effectOutcome?.status === 'copy-pending' && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => retryCopyRef.current?.()}
              >
                {t('mcpApp.generatedUi.effect.copy')}
              </Button>
            )}
            {retained && (
              <Button
                variant="ghost"
                size="sm"
                title={t(
                  viewStateHost
                    ? 'mcpApp.generatedUi.resetNotice'
                    : 'mcpApp.generatedUi.reopenNotice',
                )}
                onClick={() => {
                  pendingCopyRef.current = undefined;
                  setEffectOutcome(undefined);
                  const viewState = viewStateRef.current;
                  // Reset also clears what the card saved; if that fails,
                  // the card stays as it is and the bar says so.
                  // リセットはカードが保存した内容も消去する。失敗した場合、カードはそのまま残り、
                  // バーがその旨を表示する。
                  retained.reset(
                    viewState ? () => viewState.clear() : undefined,
                  );
                }}
              >
                {t('mcpApp.generatedUi.reset')}
              </Button>
            )}
          </div>
        )
      ) : (
        <>
          <div className={styles.header}>
            <span>MCP App</span>
            <span className={styles.server}>{display.serverName}</span>
            {retained && (
              <Button
                variant="ghost"
                size="sm"
                title={t('mcpApp.generatedUi.reopenNotice')}
                onClick={() => retained.reset()}
              >
                {t('mcpApp.generatedUi.reset')}
              </Button>
            )}
          </div>
          {retained?.reopened && (
            <div className={styles.fallback}>
              {t('mcpApp.generatedUi.reopenNotice')}
            </div>
          )}
        </>
      )}
      {error ? (
        <div className={styles.fallback}>
          {display.fallbackText || 'MCP App could not initialize.'}
        </div>
      ) : null}
      {!error && !appReady ? (
        <div className={styles.loading} role="status">
          {t(
            builtInGeneratedUi
              ? 'mcpApp.generatedUi.loading'
              : 'mcpApp.loading',
          )}
        </div>
      ) : null}
      <iframe
        ref={iframeRef}
        title={
          builtInGeneratedUi
            ? t('mcpApp.generatedUi.title')
            : `${display.serverName} MCP App`
        }
        className={styles.frame}
        style={{
          height,
          display: error ? 'none' : undefined,
          // Keep loading off-screen in layout terms but out of sight.
          // 読み込み中はレイアウト上は画面外扱いにしつつ、見えないようにしておく。
          ...(appReady
            ? {}
            : { position: 'absolute', visibility: 'hidden' as const }),
        }}
        sandbox="allow-scripts allow-forms allow-same-origin"
        referrerPolicy="origin"
        onError={() => setError('sandbox-load-failed')}
      />
    </div>
  );
}
