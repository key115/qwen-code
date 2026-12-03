import { useEffect, useState, type ReactNode } from 'react';
import type {
  ManagedAgentProvider,
  ManagedModelPreset,
} from './components/managed/managed-agent-provider';
import {
  createJavaManagedAgentProvider,
  type JavaManagedAgentProviderOptions,
} from './components/managed/java-managed-agent-provider';
import { ManagedAgentWebShell } from './ManagedAgentWebShell';
import { RootErrorFallback } from './components/RootErrorFallback';
import type { WebShellLanguage } from './i18n';
import { buildSessionPathname, parseSessionId } from './utils/sessionPath';

// 【補足】このファイルの役割: 「Managed アプリ」モード（Java 製の managed-agent-server が配信する Web Shell）で
// 起動したときのブートストラップ処理。main.tsx が hasManagedAppMarker() で判定し、true なら
// <ManagedStandaloneApp> でアプリ全体を包む。
// 流れ:
//   1. `/managed/boot` を fetch して起動設定（productScope, agentId, モデルプリセット等）を取得・検証
//   2. managedOnly でなければ createJavaManagedAgentProvider() で Provider を作り、children に渡す
//   3. managedOnly なら通常 UI を出さず ManagedGatewaySurface（ManagedAgentWebShell 単体）を表示
//   4. 失敗時は RootErrorFallback を出し、「再試行」で attempt を増やして useEffect を再実行
// 関連: components/managed/java-managed-agent-provider.ts、ManagedAgentWebShell.tsx。

// 【補足】HTML に <meta name="qwen-managed-app" content="true"> が埋め込まれているかで
// Managed アプリとして配信されたかを判定する（サーバー側がページ生成時に付与する）。
export function hasManagedAppMarker(): boolean {
  return (
    document
      .querySelector('meta[name="qwen-managed-app"]')
      ?.getAttribute('content') === 'true'
  );
}

export function ManagedStandaloneApp({
  daemonToken,
  language = 'en',
  children,
}: {
  daemonToken?: string;
  language?: WebShellLanguage;
  children: (provider: ManagedAgentProvider) => ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    provider?: ManagedAgentProvider;
    gatewayOptions?: JavaManagedAgentProviderOptions;
    error?: Error;
  }>({});
  // 【補足】起動設定の取得。daemonToken や attempt（再試行回数）が変わるたびに再実行される。
  // AbortController はアンマウント・再実行時に前回の fetch を中断し、古い応答で state を上書きしないためのもの
  // （.then 内でも signal.aborted を確認している）。
  // redirect: 'error' はリダイレクト先（ログインページ等）の HTML を設定 JSON と誤認しないため【推測】。
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    void fetch(`${window.location.origin}/managed/boot`, {
      headers: daemonToken ? { Authorization: `Bearer ${daemonToken}` } : {},
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok)
          throw new Error('Managed application is unavailable.');
        const boot: unknown = await response.json();
        // 【補足】サーバー応答は unknown として受け、`'x' in boot` と typeof で 1 項目ずつ型ガードする
        // （TS では in 演算子のチェック後にそのプロパティへアクセスできるよう型が絞り込まれる）。
        // mode === 'managed'、productScope / agentId が空でない文字列、enableWorkspaceBinding === true が必須。
        if (
          typeof boot !== 'object' ||
          boot === null ||
          !('mode' in boot) ||
          boot.mode !== 'managed' ||
          !('productScope' in boot) ||
          typeof boot.productScope !== 'string' ||
          !boot.productScope.trim() ||
          !('agentId' in boot) ||
          typeof boot.agentId !== 'string' ||
          !boot.agentId.trim() ||
          !('enableWorkspaceBinding' in boot) ||
          boot.enableWorkspaceBinding !== true ||
          ('managedOnly' in boot && typeof boot.managedOnly !== 'boolean')
        ) {
          throw new Error('Managed application returned invalid boot options.');
        }
        // 【補足】モデルプリセットの検証: 各要素に agentId・label（空でない文字列）が必須、modelId は任意。
        // さらに `modelId ?? agentId` が重複していないこと（Set のサイズ比較で判定）を確認する。
        const rawPresets = 'modelPresets' in boot ? boot.modelPresets : [];
        if (
          !Array.isArray(rawPresets) ||
          rawPresets.some(
            (item: unknown) =>
              typeof item !== 'object' ||
              item === null ||
              !('agentId' in item) ||
              typeof item.agentId !== 'string' ||
              !item.agentId.trim() ||
              ('modelId' in item &&
                (typeof item.modelId !== 'string' || !item.modelId.trim())) ||
              !('label' in item) ||
              typeof item.label !== 'string' ||
              !item.label.trim(),
          ) ||
          new Set(
            (rawPresets as ManagedModelPreset[]).map(
              (item) => item.modelId ?? item.agentId,
            ),
          ).size !== rawPresets.length
        ) {
          throw new Error(
            'Managed application returned invalid model presets.',
          );
        }
        const modelPresets = rawPresets as ManagedModelPreset[];
        if (!controller.signal.aborted) {
          const options: JavaManagedAgentProviderOptions = {
            baseUrl: window.location.origin,
            productScope: boot.productScope,
            agentId: boot.agentId,
            enableWorkspaceBinding: true,
            modelPresets,
            getHeaders: (): HeadersInit =>
              daemonToken ? { Authorization: `Bearer ${daemonToken}` } : {},
          };
          const url = new URL(window.location.href);
          if (url.searchParams.get('managed') === '1') {
            // Managed restoration must not restore a stale Local route or history target.
            // Managed 表示の復元時に、古い Local（通常モード）のルートや履歴の対象を復元してはならない。
            // 【補足】?managed=1 付きで開かれたら、URL のセッション ID・workspace・context を取り除き、
            // replaceState で履歴を増やさずに URL を書き換える。
            if (parseSessionId(url.pathname) !== undefined) {
              url.pathname = buildSessionPathname(url.pathname, undefined);
            }
            url.searchParams.delete('workspace');
            url.searchParams.delete('context');
            window.history.replaceState(null, '', url);
          }
          setState(
            'managedOnly' in boot && boot.managedOnly
              ? { gatewayOptions: options }
              : { provider: createJavaManagedAgentProvider(options) },
          );
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      });
    return () => controller.abort();
  }, [daemonToken, attempt]);

  if (state.error) {
    return (
      <RootErrorFallback
        error={state.error}
        language={language}
        onRetry={() => setAttempt((value) => value + 1)}
      />
    );
  }
  if (state.gatewayOptions) {
    return (
      <ManagedGatewaySurface
        options={state.gatewayOptions}
        language={language}
      />
    );
  }
  if (!state.provider) {
    return (
      <div role="status" style={{ padding: '2rem' }}>
        {language === 'zh-TW'
          ? '正在連線…'
          : language === 'zh-CN'
            ? '正在连接…'
            : language === 'ru'
              ? 'Подключение…'
              : 'Connecting…'}
      </div>
    );
  }
  return children(state.provider);
}

// 【補足】URL のクエリ `managedSession` から、選択中の Managed セッション ID を読む。
function selectedGatewaySession(): string | undefined {
  return (
    new URL(window.location.href).searchParams.get('managedSession') ??
    undefined
  );
}

// 【補足】managedOnly 用の画面。選択セッションを URL（?managed=1&managedSession=…）と同期する。
//   - セッション切替時は pushState で履歴に積む → ブラウザの「戻る」で前のセッションに戻れる
//   - popstate（戻る/進む）を購読して URL から sessionId を復元する
function ManagedGatewaySurface({
  options,
  language,
}: {
  options: JavaManagedAgentProviderOptions;
  language: WebShellLanguage;
}) {
  const [sessionId, setSessionId] = useState(selectedGatewaySession);
  useEffect(() => {
    const restore = () => setSessionId(selectedGatewaySession());
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  return (
    <ManagedAgentWebShell
      {...options}
      language={language}
      sessionId={sessionId}
      onSessionChange={(next) => {
        setSessionId(next);
        const url = new URL(window.location.href);
        url.searchParams.set('managed', '1');
        if (next) url.searchParams.set('managedSession', next);
        else url.searchParams.delete('managedSession');
        if (url.href !== window.location.href) {
          window.history.pushState(null, '', url);
        }
      }}
      style={{ height: '100dvh' }}
    />
  );
}
