/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログの OAuth 認証画面。表示された直後に自動で
// OAuth 認証フロー（core の MCPOAuthProvider.authenticate()）を開始し、進捗メッセージ・認可 URL・
// エラーを表示する。ユーザーはブラウザでログインを完了し、成功すると 2 秒後に自動で前画面へ戻る。
// 認可 URL は `c` キーで OSC 52 エスケープシーケンスを使ってクリップボードへコピーできる。
// 親の MCPManagementDialog.tsx が AUTHENTICATE ステップで描画し、onBack で戻ると一覧を再読み込みする。
// 【補足】core 側の進捗通知はイベントバス appEvents（utils/events.ts）経由で届く
// （OauthDisplayMessage = 表示メッセージ、OauthAuthUrl = ブラウザで開く認可 URL）。

import { useState, useCallback, useRef, useEffect } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';
import type { AuthenticateStepProps } from '../types.js';
import { useConfig } from '../../../contexts/ConfigContext.js';
import {
  MCPOAuthProvider,
  MCPOAuthTokenStorage,
  getErrorMessage,
} from '@qwen-code/qwen-code-core';
import type { OAuthDisplayPayload } from '@qwen-code/qwen-code-core';
import { appEvents, AppEvent } from '../../../../utils/events.js';
import {
  osc8Hyperlink,
  supportsHyperlinks,
  wrapForMultiplexer,
} from '../../../utils/osc8.js';

// 【補足】認証の進行状態。idle（未開始）→ authenticating（実行中）→ success / error と遷移する。
type AuthState = 'idle' | 'authenticating' | 'success' | 'error';

// 【補足】AUTO_BACK_DELAY_MS: 認証成功後に自動で前画面へ戻るまでの待ち時間。
// COPY_FEEDBACK_MS: 「コピーしました」等のフィードバック表示を元に戻すまでの時間。
const AUTO_BACK_DELAY_MS = 2000;
const COPY_FEEDBACK_MS = 2000;

/**
 * Copy a string to the user's clipboard using the OSC 52 terminal escape
 * sequence. Works through SSH and most web terminals (iTerm2, Windows
 * Terminal, xterm.js-based emulators) without spawning a subprocess.
 * Returns true if the sequence was written to a TTY; false otherwise.
 * A return of true does not guarantee the terminal accepted the write —
 * some terminals disable OSC 52 by default.
 *
 * 日本語
 * OSC 52 という端末エスケープシーケンスを使って、文字列をユーザーのクリップボードにコピーする。
 * サブプロセス（pbcopy 等）を起動せずに、SSH 越しや多くのWeb端末（iTerm2、Windows Terminal、
 * xterm.js ベースのエミュレーター）でも動作する。
 * シーケンスを TTY に書き込めたら true、そうでなければ false を返す。
 * true でも端末が書き込みを受け入れたとは限らない（OSC 52 を既定で無効にしている端末もある）。
 * 【補足】シーケンスの形式は `ESC ] 52 ; c ; <Base64 文字列> BEL`。tmux/screen 等の
 * マルチプレクサー越しに届くよう wrapForMultiplexer()（ui/utils/osc8.ts）で包んでいる。
 * 書き込み先は stderr を優先し、TTY でなければ stdout、どちらも TTY でなければ諦める。
 */
function copyToClipboardViaOsc52(text: string): boolean {
  // Prevent multi-megabyte escape sequences that can crash/hang terminals.
  // 端末をクラッシュ／フリーズさせかねない、数メガバイト級のエスケープシーケンスを防ぐ。
  const MAX_OSC52_BYTES = 75_000;
  if (Buffer.byteLength(text, 'utf-8') > MAX_OSC52_BYTES) {
    return false;
  }
  const base64 = Buffer.from(text, 'utf8').toString('base64');
  const seq = wrapForMultiplexer(`\x1b]52;c;${base64}\x07`);
  const stream = process.stderr.isTTY
    ? process.stderr
    : process.stdout.isTTY
      ? process.stdout
      : null;
  if (!stream) return false;
  try {
    stream.write(seq, (err) => {
      if (err) {
        // Async write failure - log but don't change return value
        // 非同期の書き込み失敗。ログには出すが戻り値は変えない（すでに true を返しているため）。
        // eslint-disable-next-line no-console
        console.warn('copyToClipboardViaOsc52: async write failed:', err);
      }
    });
    return true;
  } catch {
    return false;
  }
}

export const AuthenticateStep: React.FC<AuthenticateStepProps> = ({
  server,
  onBack,
  isActive = true,
}) => {
  const config = useConfig();
  // 【補足】画面の状態: authState=進行状態、messages=進捗メッセージ一覧、errorMessage=失敗時のメッセージ、
  // authUrl=ブラウザで開く認可 URL、copyState=URL コピー操作のフィードバック表示状態。
  // copyState の型は判別可能なユニオン型（discriminated union）で、status が 'idle' 以外のときだけ nonce を持つ。
  const [authState, setAuthState] = useState<AuthState>('idle');
  const [messages, setMessages] = useState<string[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<
    { status: 'idle' } | { status: 'copied' | 'unsupported'; nonce: number }
  >({ status: 'idle' });
  // 【補足】認証処理の多重実行を防ぐフラグ。useRef は再レンダリングを起こさずに値を保持する入れ物
  // （.current で読み書きする。インスタンスフィールドのようなもの）。
  const isRunning = useRef(false);

  // 【補足】OAuth 認証の本体。処理の流れ:
  // 1. MCPOAuthProvider.authenticate() で OAuth フロー（ローカルでコールバックを待ち受け、ブラウザでログイン）を実行
  // 2. 認証済みの状態でツールを再ディスカバリーし、見つかったツール数を表示
  // 3. LLM クライアントにツール定義を再設定（setTools）し、モデルが新しいツールを使えるようにする
  // 4. 成功なら 'success'、例外なら 'error' に遷移。finally で多重実行フラグを戻す

  const runAuthentication = useCallback(async () => {
    if (!server || !config || isRunning.current) return;
    isRunning.current = true;

    setAuthState('authenticating');
    setMessages([]);
    setErrorMessage(null);

    try {
      setMessages([
        t("Starting OAuth authentication for MCP server '{{name}}'...", {
          name: server.name,
        }),
      ]);

      // 【補足】設定に oauth 項目が無い場合でも、enabled: false の既定設定で認証を試みる
      // （authorizationUrl が無ければ、core の MCPOAuthProvider.authenticate() がサーバー URL から
      // OAuth 設定のディスカバリーを試みるため）。
      let oauthConfig = server.config.oauth;
      if (!oauthConfig) {
        oauthConfig = { enabled: false };
      }

      const mcpServerUrl = server.config.httpUrl || server.config.url;
      const authProvider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
      await authProvider.authenticate(
        server.name,
        oauthConfig,
        mcpServerUrl,
        appEvents,
      );

      setMessages((prev) => [
        ...prev,
        t("Successfully authenticated and refreshed tools for '{{name}}'.", {
          name: server.name,
        }),
      ]);

      // Trigger tool re-discovery to pick up authenticated server
      // 認証済みになったサーバーを反映させるため、ツールの再ディスカバリーを実行する。
      const toolRegistry = config.getToolRegistry();
      if (toolRegistry) {
        setMessages((prev) => [
          ...prev,
          t("Re-discovering tools from '{{name}}'...", {
            name: server.name,
          }),
        ]);
        await toolRegistry.discoverToolsForServer(server.name);

        // Show discovered tool count
        // 見つかったツールの数を表示する。
        const discoveredTools = toolRegistry.getToolsByServer(server.name);
        setMessages((prev) => [
          ...prev,
          t("Discovered {{count}} tool(s) from '{{name}}'.", {
            count: String(discoveredTools.length),
            name: server.name,
          }),
        ]);
      }

      // Update the client with the new tools
      // 新しいツールでクライアントを更新する（LLM に渡すツール宣言を作り直す）。
      const llmClient = config.getLlmClient();
      if (llmClient) {
        await llmClient.setTools();
      }

      setMessages((prev) => [
        ...prev,
        t('Authentication complete. Returning to server details...'),
      ]);

      setAuthState('success');
    } catch (error) {
      setErrorMessage(getErrorMessage(error));
      setAuthState('error');
    } finally {
      isRunning.current = false;
    }
  }, [server, config]);

  // Subscribe to OAuth events for the lifetime of this component. Keeping
  // the subscription tied to mount/unmount (rather than to runAuthentication's
  // async flow) ensures listeners are released immediately on unmount even if
  // the authentication promise is still pending.
  //
  // 日本語
  // このコンポーネントが存在する間だけ OAuth イベントを購読する。購読を runAuthentication の
  // 非同期処理ではなくマウント／アンマウントに結び付けることで、認証の Promise がまだ
  // 完了していなくても、アンマウント時にリスナーが即座に解放されるようにしている。
  // 【補足】表示メッセージは文字列か { key, params }（i18n キー）のどちらかで届くため、後者は t() で翻訳する。
  useEffect(() => {
    const displayListener = (message: OAuthDisplayPayload) => {
      const text =
        typeof message === 'string' ? message : t(message.key, message.params);
      setMessages((prev) => [...prev, text]);
    };
    const authUrlListener = (url: string) => {
      setAuthUrl(url);
    };
    appEvents.on(AppEvent.OauthDisplayMessage, displayListener);
    appEvents.on(AppEvent.OauthAuthUrl, authUrlListener);
    return () => {
      appEvents.removeListener(AppEvent.OauthDisplayMessage, displayListener);
      appEvents.removeListener(AppEvent.OauthAuthUrl, authUrlListener);
    };
  }, []);

  // 【補足】マウント時に 1 回だけ認証を開始する。依存配列を意図的に空にしているため、
  // 直後の eslint-disable で exhaustive-deps ルールの警告を抑止している。
  useEffect(() => {
    runAuthentication();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-navigate back after authentication succeeds
  // 認証が成功したら、一定時間後に自動で前画面へ戻る。
  // 【補足】クリーンアップで clearTimeout しているので、先に Esc で戻った場合はタイマーが取り消される。
  useEffect(() => {
    if (authState !== 'success') return;
    const timer = setTimeout(() => {
      onBack();
    }, AUTO_BACK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [authState, onBack]);

  // 【補足】キー操作: Esc=戻る（認証処理自体は中断されない）。c=認可 URL をクリップボードへコピー
  // （Ctrl/Meta 修飾や貼り付け入力の一部は除外し、認証中で URL がある場合のみ）。
  // nonce に Date.now() を入れ、同じ状態でも毎回新しいオブジェクトにして表示タイマーをリセットさせる。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
        return;
      }
      if (
        key.name === 'c' &&
        !key.ctrl &&
        !key.meta &&
        !key.paste &&
        authUrl &&
        authState === 'authenticating'
      ) {
        const ok = copyToClipboardViaOsc52(authUrl);
        setCopyState({
          status: ok ? 'copied' : 'unsupported',
          nonce: Date.now(),
        });
      }
    },
    { isActive },
  );

  useEffect(() => {
    if (copyState.status === 'idle') return;
    const timer = setTimeout(
      () => setCopyState({ status: 'idle' }),
      COPY_FEEDBACK_MS,
    );
    return () => clearTimeout(timer);
    // Depend on the nonce so repeated presses reset the timer.
    // nonce（実際には copyState オブジェクト全体）に依存させ、繰り返し押したときにタイマーがリセットされるようにする。
  }, [copyState]);

  if (!server) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No server selected')}</Text>
      </Box>
    );
  }

  // 【補足】認可 URL は、端末が OSC 8 ハイパーリンクに対応していればクリック可能なリンクとして表示する。
  // 【補足】JSX 内コメントの訳:
  // - Server info: サーバー情報
  // - Progress messages: 進捗メッセージ
  // - Error message: エラーメッセージ
  // - Action hints: 操作ヒント
  return (
    <Box flexDirection="column" gap={1}>
      {/* Server info */}
      <Box>
        <Text color={theme.text.secondary}>
          {t('Server:')} {server.name}
        </Text>
      </Box>

      {/* Progress messages */}
      {messages.length > 0 && (
        <Box flexDirection="column">
          {messages.map((msg, i) => (
            <Text key={i} color={theme.text.secondary}>
              {msg}
            </Text>
          ))}
        </Box>
      )}

      {/* Error message */}
      {authState === 'error' && errorMessage && (
        <Box>
          <Text color={theme.status.error}>{errorMessage}</Text>
        </Box>
      )}

      {authUrl && (
        <Box>
          <Text color={theme.text.accent}>
            {supportsHyperlinks() ? osc8Hyperlink(authUrl) : authUrl}
          </Text>
        </Box>
      )}

      {/* Action hints */}
      <Box flexDirection="column">
        {authState === 'authenticating' && (
          <Text color={theme.text.secondary}>
            {t('Authenticating... Please complete the login in your browser.')}
          </Text>
        )}
        {authState === 'authenticating' && authUrl && (
          <Text
            bold={copyState.status === 'idle'}
            color={
              copyState.status === 'copied'
                ? theme.status.success
                : copyState.status === 'unsupported'
                  ? theme.status.warning
                  : theme.text.accent
            }
          >
            {copyState.status === 'copied'
              ? t(
                  'Copy request sent to your terminal. If paste is empty, copy the URL above manually.',
                )
              : copyState.status === 'unsupported'
                ? t('Cannot write to terminal — copy the URL above manually.')
                : t('Press c to copy the authorization URL to your clipboard.')}
          </Text>
        )}
        {authState === 'success' && (
          <Text color={theme.status.success}>
            {t('Authentication successful.')}
          </Text>
        )}
      </Box>
    </Box>
  );
};
