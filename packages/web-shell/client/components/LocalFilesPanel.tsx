/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ローカルファイル」機能（ブラウザで選んだ手元のディレクトリを、
// 逆方向の MCP チャネル経由でエージェントのツールとして公開する機能）のポップオーバー本文。
// 接続フェーズ（LocalFilesPhase）ごとに状態表示・ブロッカー（使えない理由）の説明・
// 接続/再接続/切断/ディレクトリ変更/コマンドコピーのボタンを出し分ける。
// フックやポータルを持たない純粋な表示コンポーネントで、デーモン版の LocalFilesControl.tsx と
// Managed 版の ManagedLocalFilesControl.tsx の両方から使われる。状態ドット・ツールチップ用の
// ヘルパー関数（getLocalFilesDotClass / getLocalFilesTooltip）もここで共有している。
import { useI18n } from '../i18n';
import type { LocalFilesBlocker } from '../local-files/capabilities';
import type {
  LocalFilesPhase,
  LocalFilesStatus,
} from '../local-files/useLocalFilesBridge';
import { Button } from './ui/button';
import { Spinner } from './ui/spinner';

// 【補足】フェーズ → 状態表示の i18n キーの対応表。`Record<LocalFilesPhase, string>` により、
// LocalFilesPhase の全メンバーにキーが無いとコンパイルエラーになる（網羅性チェック。Java の EnumMap より厳格）。
const STATUS_KEY: Record<LocalFilesPhase, string> = {
  unavailable: 'localFiles.status.unavailable',
  'needs-session': 'localFiles.status.needsSession',
  idle: 'localFiles.status.idle',
  'needs-gesture': 'localFiles.status.needsGesture',
  'held-elsewhere': 'localFiles.status.heldElsewhere',
  connecting: 'localFiles.status.connecting',
  registering: 'localFiles.status.registering',
  connected: 'localFiles.status.connected',
  reconnecting: 'localFiles.status.reconnecting',
  failed: 'localFiles.status.failed',
};

// 【補足】ブロッカー（機能が使えない理由。local-files/capabilities.ts で判定）→ 説明文の i18n キー。
// insecure-context: HTTPS/localhost 以外で File System Access API が使えない、cross-origin-frame: 別オリジンの
// iframe 内、unsupported-browser: API 非対応ブラウザ、workspace-*: ワークスペースが対象外/解決中、
// unsupported-daemon: デーモンが逆方向 MCP チャネルを有効にしていない。
const BLOCKER_KEY: Record<NonNullable<LocalFilesBlocker>, string> = {
  'insecure-context': 'localFiles.blocker.insecureContext',
  'cross-origin-frame': 'localFiles.blocker.crossOriginFrame',
  'unsupported-browser': 'localFiles.blocker.unsupportedBrowser',
  'workspace-ineligible': 'localFiles.blocker.workspaceIneligible',
  'workspace-resolving': 'localFiles.blocker.workspaceResolving',
  'unsupported-daemon': 'localFiles.blocker.unsupportedDaemon',
};

// 【補足】処理中（スピナー表示・接続ボタン無効）とみなすフェーズ。
const BUSY: readonly LocalFilesPhase[] = [
  'connecting',
  'registering',
  'reconnecting',
];

/** Concrete command that enables the reverse channel on the daemon. （デーモン側で逆方向チャネルを有効にする具体的な起動コマンド） */
export const LOCAL_FILES_DAEMON_COMMAND =
  'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve';

/**
 * The startup command in the user's shell syntax: the POSIX env-prefix form
 * is not parseable by PowerShell, so on Windows the affordance must copy the
 * `$env:` form or the one action the blocker offers cannot enable the feature.
 * The variable name is the literal run-qwen-serve.ts reads.
 *
 * 日本語
 * ユーザーのシェル構文に合わせた起動コマンド。POSIX の「環境変数を前置する」形式は PowerShell では
 * 解釈できないため、Windows では `$env:` 形式をコピーさせる必要がある。そうしないと、ブロッカー表示が
 * 提示する唯一の操作で機能を有効化できない。変数名は run-qwen-serve.ts が読み取るリテラルと同じ。
 * 【補足】platform には navigator.platform 等の文字列が渡される想定【推測】。"win" を含めば Windows とみなす。
 */
export function deriveLocalFilesDaemonCommand(
  platform: string | undefined,
): string {
  return /win/i.test(platform ?? '')
    ? '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve'
    : LOCAL_FILES_DAEMON_COMMAND;
}

/**
 * Trigger dot color per phase. `null` means no dot. Failed and needs-gesture
 * get distinct colors so a broken or re-authorization-pending bridge is not
 * invisible the way a plain busy dot made it. `held-elsewhere` stays muted
 * (not primary): the bridge is live but owned by another tab, so this tab must
 * not read the dot as "I have a working bridge here". The warning states use
 * the theme-aware `--warning-color` token (App.module.css) rather than a fixed
 * palette color, so the dot keeps contrast in the light theme too.
 *
 * 日本語
 * フェーズごとのトリガーボタンのドット色。`null` はドット無し。failed と needs-gesture には別々の色を割り当て、
 * 壊れたブリッジや再認可待ちのブリッジが、以前の単なる「処理中」ドットのように目立たなくならないようにする。
 * `held-elsewhere` は控えめな色（primary ではない）のまま: ブリッジは動いているが別タブが所有しているので、
 * このタブがドットを「ここで動くブリッジがある」と読ませてはならない。警告系の状態は固定パレット色ではなく
 * テーマ対応の `--warning-color` トークン（App.module.css）を使い、ライトテーマでもコントラストを保つ。
 */
export function getLocalFilesDotClass(status: LocalFilesStatus): string | null {
  switch (status.phase) {
    case 'connected':
      return 'bg-primary';
    case 'held-elsewhere':
    case 'connecting':
    case 'registering':
      return 'bg-muted-foreground';
    case 'reconnecting':
    case 'needs-gesture':
      return 'bg-[var(--warning-color)]';
    case 'failed':
      return 'bg-destructive';
    default:
      return null;
  }
}

/** Tooltip naming the state (and directory) instead of the static label. （固定ラベルではなく、状態（とディレクトリ名）を示すツールチップ文言） */
export function getLocalFilesTooltip(
  status: LocalFilesStatus,
  t: (key: string) => string,
): string {
  const name = status.rootName ? ` (${status.rootName})` : '';
  // Mirror the panel's transient predicate: a resolving blip is "still
  // resolving", not the permanent "Unavailable here" the raw phase key names.
  // パネル側の「一時的な状態」の判定と揃える: 解決中の一瞬は「まだ解決中」であり、
  // 生のフェーズキーが示す恒久的な「ここでは利用不可」ではない。
  const statusKey =
    status.blocker === 'workspace-resolving'
      ? 'localFiles.status.resolving'
      : STATUS_KEY[status.phase];
  return `${t('localFiles.trigger')} — ${t(statusKey)}${name}`;
}

export interface LocalFilesPanelProps {
  status: LocalFilesStatus;
  onConnect: () => void;
  onDisconnect: () => void;
  onOpenInNewTab: () => void;
  /** Offered only while connected; re-opens the picker for a new grant. （接続中のみ提供。ピッカーを開き直して新しいディレクトリ許可を得る） */
  onChangeDirectory?: () => void;
  /** Bound session title, shown while connected when known. （接続先セッションのタイトル。分かっていれば接続中に表示する） */
  sessionName?: string;
  /** Offered in needs-session when the host can create a session. （ホストがセッションを作成できる場合に needs-session 状態で提供される） */
  onNewSession?: () => void;
  /** Copies a concrete fix command; absent hosts render no copy buttons. （具体的な対処コマンドをコピーする。未指定のホストではコピーボタンを描画しない） */
  onCopyCommand?: (command: string) => void;
  /** SSH tunnel command for the insecure-context blocker, when derivable. （insecure-context ブロッカー用の SSH トンネルコマンド。導出できる場合のみ） */
  tunnelCommand?: string;
  /** Local port the tunnel binds; the blocker copy names the address to open. （トンネルがバインドするローカルポート。ブロッカーの説明文で開くべきアドレスとして示す） */
  tunnelLocalPort?: number;
  /** Daemon startup command in the user's shell syntax; defaults to POSIX. （ユーザーのシェル構文でのデーモン起動コマンド。既定は POSIX 形式） */
  daemonCommand?: string;
}

/**
 * The popover body, kept prop-driven and free of hooks/portals so the phase →
 * affordance mapping is testable without a Radix portal or a daemon provider.
 *
 * 日本語
 * ポップオーバーの本文。props だけで動き、フックやポータルを持たないようにしてあるので、
 * 「フェーズ → 表示する操作」の対応を Radix のポータルやデーモンプロバイダー無しでテストできる。
 */
export function LocalFilesPanel({
  status,
  onConnect,
  onDisconnect,
  onOpenInNewTab,
  onChangeDirectory,
  sessionName,
  onNewSession,
  onCopyCommand,
  tunnelCommand,
  tunnelLocalPort,
  daemonCommand,
}: LocalFilesPanelProps) {
  const { t } = useI18n();
  const busy = BUSY.includes(status.phase);
  const active =
    status.phase === 'connected' || status.phase === 'held-elsewhere';
  // A grant worth releasing: a directory is bound, or a bridge is running.
  // 解放する価値のある許可がある状態: ディレクトリが紐付いているか、ブリッジが動いている。
  const granted = status.rootName !== undefined || busy || active;
  const canConnect = status.phase !== 'unavailable' && !busy && !active;
  // The one transient blocker: pairing it with the permanent "Unavailable
  // here" header would assert impossibility next to a promise of progress.
  // 唯一の一時的なブロッカー: これを恒久的な「ここでは利用不可」の見出しと並べると、
  // 進行中を示しながら同時に「不可能」と断言することになってしまう。
  const resolving = status.blocker === 'workspace-resolving';
  // 【補足】接続ボタンの文言: 再認可待ちなら「再接続」、ディレクトリ選択済みで失敗したなら「再試行」、
  // それ以外は「接続」。
  const connectLabel =
    status.phase === 'needs-gesture'
      ? t('localFiles.reconnect')
      : status.phase === 'failed' && status.rootName !== undefined
        ? t('localFiles.retry')
        : t('localFiles.connect');

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        {busy || resolving ? <Spinner /> : null}
        <h2 className="text-sm font-medium">{t('localFiles.title')}</h2>
        <span className="ml-auto text-xs text-muted-foreground">
          {resolving
            ? t('localFiles.status.resolving')
            : t(STATUS_KEY[status.phase])}
        </span>
      </div>

      <p className="text-xs text-muted-foreground">{t('localFiles.hint')}</p>

      {status.rootName ? (
        <dl className="flex flex-col gap-1 text-xs">
          <div className="flex gap-2">
            <dt className="text-muted-foreground">
              {t('localFiles.directory')}
            </dt>
            <dd className="ml-auto break-all font-mono">{status.rootName}</dd>
          </div>
          {status.phase === 'connected' && sessionName ? (
            <div className="flex gap-2">
              <dt className="text-muted-foreground">
                {t('localFiles.session')}
              </dt>
              <dd className="ml-auto break-all">{sessionName}</dd>
            </div>
          ) : null}
          {status.toolCount === undefined ? null : (
            <p className="text-right text-muted-foreground">
              {t('localFiles.tools', { count: status.toolCount })}
            </p>
          )}
        </dl>
      ) : null}

      {status.phase === 'unavailable' && status.blocker ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {t(
              BLOCKER_KEY[status.blocker],
              status.blocker === 'insecure-context' &&
                tunnelLocalPort !== undefined
                ? { localPort: tunnelLocalPort }
                : undefined,
            )}
          </p>
          {status.blocker === 'cross-origin-frame' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenInNewTab}
            >
              {t('localFiles.openInNewTab')}
            </Button>
          ) : null}
          {status.blocker === 'unsupported-daemon' && onCopyCommand ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                onCopyCommand(daemonCommand ?? LOCAL_FILES_DAEMON_COMMAND)
              }
            >
              {t('localFiles.copyStartupCommand')}
            </Button>
          ) : null}
          {status.blocker === 'insecure-context' &&
          onCopyCommand &&
          tunnelCommand ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onCopyCommand(tunnelCommand)}
            >
              {t('localFiles.copyTunnelCommand')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {status.phase === 'needs-session' ? (
        <p className="text-xs text-muted-foreground">
          {t('localFiles.needsSessionHint')}
        </p>
      ) : null}

      {status.phase === 'failed' && status.message ? (
        <p className="text-xs text-destructive" role="alert">
          {status.message}
        </p>
      ) : null}

      <div className="flex gap-2">
        {canConnect ? (
          <Button type="button" variant="outline" size="sm" onClick={onConnect}>
            {connectLabel}
          </Button>
        ) : null}
        {status.phase === 'needs-session' && onNewSession ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onNewSession}
          >
            {t('localFiles.newSession')}
          </Button>
        ) : null}
        {status.phase === 'connected' && onChangeDirectory ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onChangeDirectory}
          >
            {t('localFiles.changeDirectory')}
          </Button>
        ) : null}
        {granted ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDisconnect}
          >
            {t('localFiles.disconnect')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
