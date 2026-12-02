/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンモード（qwen serve に接続する通常モード）の「ローカルファイル」入口。
// サイドバーのフッターボタン + ポップオーバーを描画し、ブラウザで選んだ手元のディレクトリを
// WebSocket 上の逆方向 MCP チャネル（client_mcp_over_ws）でエージェントに公開する。
// 主な責務:
//   1. セッションのワークスペースから、ブリッジがどの経路で接続すべきか（legacy /acp か、
//      ワークスペース修飾ルートか、提供しない/判定保留か）を判定する（resolveLocalFilesWorkspaceRoute）。
//   2. 信頼されていない（untrusted）/ live ワークスペースではブリッジを提供しない（fail closed）。
//   3. local-files/useLocalFilesBridge.ts のフックで実際の接続状態を管理し、LocalFilesPanel.tsx で表示する。
// sidebar/WebShellSidebar.tsx と DesktopRelayControl.tsx から使われる。
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { FolderOpenIcon } from 'lucide-react';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import type { AcpWorkspaceSelector } from '../local-files/bridge-client';
import {
  useLocalFilesBridge,
  type LocalFilesPhase,
} from '../local-files/useLocalFilesBridge';
import { resolveVoiceWorkspaceTarget } from '../voice/voice-workspace-target';
import { writeClipboardText } from '../utils/clipboard';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { requestToast } from './ToastHost';
import { useWebShellPortalRoot } from '../portalRoot';
import {
  LOCAL_FILES_DAEMON_COMMAND,
  LocalFilesPanel,
  deriveLocalFilesDaemonCommand,
  getLocalFilesDotClass,
  getLocalFilesTooltip,
  type LocalFilesPanelProps,
} from './LocalFilesPanel';
import { cn } from '@/lib/utils';

// 【補足】LocalFilesPanel.tsx 側の定義を、既存の import 元（このファイル）からも参照できるよう再エクスポートしている。
export {
  LOCAL_FILES_DAEMON_COMMAND,
  LocalFilesPanel,
  deriveLocalFilesDaemonCommand,
  getLocalFilesDotClass,
  getLocalFilesTooltip,
  type LocalFilesPanelProps,
};

// 【補足】SSH ポートフォワード（ssh -L）の接続先情報。host: デーモンのホスト、remotePort: デーモンのポート、
// localPort: 手元でバインドするポート。
interface LocalFilesTunnelTarget {
  host: string;
  remotePort: number;
  localPort: number;
}

/**
 * Parse the daemon URL into an SSH tunnel target. The local bind port is
 * always DIFFERENT from the daemon's port: in the same-machine LAN case (the
 * browser runs on the daemon host and the page was opened via the LAN IP)
 * the daemon already holds that port, so an identity forward cannot bind.
 * The offset also keeps the bind unprivileged (a non-root user cannot bind
 * 80/443); it wraps down for ports near the top of the range. The remote
 * port stays the daemon's. IPv6 hostnames are unbracketed because ssh takes
 * a bare host.
 *
 * The host is allowlisted because the command is pasted into a shell: the
 * WHATWG URL parser preserves shell metacharacters in the host (`http://a;b/`
 * parses with hostname `a;b`), and a leading `-` would reach ssh's own option
 * parser. `:` stays allowed for bare IPv6 addresses. Returns undefined for a
 * relative/base-less URL or a host outside the allowlist (no safe tunnel).
 *
 * 日本語
 * デーモン URL を解析して SSH トンネルの接続先にする。ローカルのバインドポートは常にデーモンのポートと
 * **異なる** 値にする: 同一マシンの LAN ケース（ブラウザがデーモンと同じホストで動き、ページを LAN IP で
 * 開いた場合）ではデーモンが既にそのポートを使っているので、同じ番号への転送はバインドできないため。
 * オフセットを足すことで特権ポートも避けられる（非 root ユーザーは 80/443 をバインドできない）。
 * 範囲上限に近いポートでは逆に引き算する。リモート側のポートはデーモンのものをそのまま使う。
 * ssh は角括弧なしのホストを受け取るので、IPv6 のホスト名からは角括弧を外す。
 *
 * コマンドはシェルに貼り付けられるため、ホストは許可リスト方式で検査する: WHATWG の URL パーサーは
 * ホスト中のシェルメタ文字を保持し（`http://a;b/` はホスト名 `a;b` として解析される）、先頭の `-` は
 * ssh 自身のオプション解析に渡ってしまう。素の IPv6 アドレスのため `:` は許可する。相対 URL・ベースの無い
 * URL や、許可リスト外のホストでは undefined を返す（安全なトンネルが作れない）。
 * 【補足】例: http://example:4170 → { host: 'example', remotePort: 4170, localPort: 12170 }。
 */
function parseLocalFilesTunnelTarget(
  baseUrl: string,
): LocalFilesTunnelTarget | undefined {
  try {
    const url = new URL(baseUrl);
    if (!url.hostname) return undefined;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!/^[A-Za-z0-9._:-]+$/.test(host) || host.startsWith('-')) {
      return undefined;
    }
    const remotePort = Number(
      url.port || (url.protocol === 'https:' ? '443' : '80'),
    );
    const localPort =
      remotePort + 8000 <= 65535 ? remotePort + 8000 : remotePort - 8000;
    return { host, remotePort, localPort };
  } catch {
    return undefined;
  }
}

/** Derive the SSH tunnel command for the insecure-context blocker. （insecure-context ブロッカー用の SSH トンネルコマンドを組み立てる） */
export function deriveLocalFilesTunnelCommand(
  baseUrl: string,
): string | undefined {
  const target = parseLocalFilesTunnelTarget(baseUrl);
  if (target === undefined) return undefined;
  return `ssh -L ${target.localPort}:localhost:${target.remotePort} ${target.host}`;
}

/** The local port the copied tunnel binds — the address the user must open. （コピーしたトンネルがバインドするローカルポート。ユーザーが開くべきアドレス） */
export function deriveLocalFilesTunnelLocalPort(
  baseUrl: string,
): number | undefined {
  return parseLocalFilesTunnelTarget(baseUrl)?.localPort;
}

interface LocalFilesControlProps {
  /**
   * Class for the trigger button. Required, and supplied by the host surface
   * (the sidebar passes its own footer-button class) so the entry matches its
   * neighbours instead of inventing a second button style.
   *
   * 日本語
   * トリガーボタンのクラス。必須で、配置先の画面が渡す（サイドバーは自身のフッターボタン用クラスを渡す）。
   * これにより入口が隣のボタンと揃い、別のボタンスタイルを新たに作らずに済む。
   */
  triggerClassName: string;
  /** Keep the bridge mounted while its menu trigger is absent. （メニューのトリガーが無い間もブリッジをマウントしたままにするためのポータル先） */
  portalContainer?: HTMLElement | null;
  /**
   * The merged workspace list (capabilities snapshot plus a locked workspace
   * registered before the snapshot). The sidebar already holds it; resolving
   * on the bare snapshot alone would collapse a locked workspace's session
   * onto the primary mount.
   *
   * 日本語
   * 統合済みのワークスペース一覧（capabilities スナップショット + スナップショットより前に登録された
   * ロック済みワークスペース）。サイドバーが既に保持している。素のスナップショットだけで判定すると、
   * ロック済みワークスペースのセッションがプライマリのマウントに潰れてしまう。
   */
  workspaces?: readonly DaemonWorkspaceCapability[];
}

/**
 * Resolve how a session's bridge must dial, with the same rules voice uses
 * for the eligible cases (primary → legacy `/acp`, trusted secondary →
 * workspace-qualified route). Unlike voice, this surface also needs an
 * explicit "no bridge" outcome: an untrusted or live workspace must withhold
 * the entry instead of collapsing onto the primary mount, and
 * `{ kind: 'pending' }` is reserved for "cannot tell yet" (capabilities
 * snapshot or registry entry not landed). The resolver never returns
 * `undefined`; whether a resolved route may actually be offered also depends
 * on the daemon's client_mcp_over_ws feature gate, which the caller applies
 * separately.
 *
 * 日本語
 * セッションのブリッジがどの経路で接続すべきかを判定する。対象となるケースでは音声機能（voice）と同じ規則を
 * 使う（プライマリ → 従来の `/acp`、信頼済みセカンダリ → ワークスペース修飾ルート）。voice と違い、
 * この画面には明示的な「ブリッジ無し」の結果も必要: 信頼されていない、または live のワークスペースでは、
 * プライマリのマウントに潰すのではなく入口自体を出さない。`{ kind: 'pending' }` は「まだ判断できない」
 * （capabilities スナップショットやレジストリのエントリが未着）専用。リゾルバーは `undefined` を返さない。
 * 解決したルートを実際に提供してよいかは、デーモンの client_mcp_over_ws 機能ゲートにも依存し、
 * それは呼び出し側が別途適用する。
 * 【補足】判別可能なユニオン型。legacy=従来の /acp、qualified=ワークスペース指定ルート、
 * none=提供しない、pending=判定保留。
 */
export type LocalFilesWorkspaceRoute =
  | { kind: 'legacy' }
  | { kind: 'qualified'; selector: AcpWorkspaceSelector }
  | { kind: 'none' }
  | { kind: 'pending' };

export function resolveLocalFilesWorkspaceRoute(options: {
  capabilities: DaemonCapabilities | undefined;
  workspaces?: readonly DaemonWorkspaceCapability[];
  workspaceCwd: string | undefined;
  sessionId: string | undefined;
}): LocalFilesWorkspaceRoute {
  // Until the snapshot lands no judgement is possible: starting the bridge
  // now would dial the bare /acp primary mount for a session the primary
  // mount does not own.
  // スナップショットが届くまでは判断できない: 今ブリッジを開始すると、プライマリのマウントが
  // 所有していないセッションのために素の /acp プライマリマウントへ接続してしまう。
  if (options.capabilities === undefined) return { kind: 'pending' };
  // 【補足】voice/voice-workspace-target.ts の共通リゾルバーで接続先を求める。
  // `...(cond ? {} : { workspaces })` はスプレッド構文で、値があるときだけプロパティを含めるイディオム。
  const target = resolveVoiceWorkspaceTarget({
    capabilities: options.capabilities,
    ...(options.workspaces === undefined
      ? {}
      : { workspaces: options.workspaces }),
    intendedCwd: options.workspaceCwd,
    sessionId: options.sessionId,
  });
  if (target !== undefined) {
    if (target.route === 'workspace-qualified') {
      return { kind: 'qualified', selector: target.selector };
    }
    // The shared resolver exempts the primary workspace from its trust/live
    // test (voice gates that case behind its own feature flag), but this
    // surface must withhold: the bare /acp mount performs no trust check at
    // registration, so an untrusted or live primary would receive the granted
    // directory - write tool included.
    // 共通リゾルバーはプライマリワークスペースを信頼/live の検査から除外している（voice はそのケースを
    // 独自の機能フラグで制御する）が、この画面では提供を控えなければならない: 素の /acp マウントは
    // 登録時に信頼チェックを行わないので、信頼されていない・live のプライマリが、許可されたディレクトリ
    // （書き込みツールを含む）を受け取ってしまう。
    // The lookup keys on the target's cwd: with no session yet the shared
    // resolver matched the primary by the cwd it derived itself, so keying
    // on the undefined workspaceCwd would miss and fail open.
    // 検索のキーにはターゲットの cwd を使う: セッションがまだ無い場合、共通リゾルバーは自分で導出した
    // cwd でプライマリを照合しているため、undefined の workspaceCwd をキーにすると見つからず、
    // 安全側に倒れない（fail open）ことになる。
    const entryCwd = target.cwd ?? options.workspaceCwd;
    const entry = (
      options.workspaces ?? options.capabilities?.workspaces
    )?.find((w) => w.cwd === entryCwd);
    // `trusted !== true`, not `=== false`: a field absent on the wire must
    // withhold like an explicit false, as session-context does for the same
    // field. This surface fails closed.
    // `=== false` ではなく `trusted !== true` で判定する: 通信上フィールドが欠けている場合も、
    // session-context が同じフィールドに対して行っているように明示的 false と同様に提供を控える。
    // この画面は安全側に倒す（fail closed）。
    if (
      entry !== undefined &&
      (entry.kind === 'live' || entry.trusted !== true)
    ) {
      return { kind: 'none' };
    }
    return { kind: 'legacy' };
  }
  const list = options.workspaces ?? options.capabilities.workspaces;
  // A daemon that advertises dynamic registration but has published no
  // workspace entries yet is bootstrapping, not registry-less: its trust
  // verdict has not landed, so withhold rather than answer eligible for a
  // primary the bare mount would register without any trust check.
  // 動的登録を公開しているのにワークスペースのエントリがまだ 1 つも無いデーモンは、レジストリが
  // 無いのではなく起動処理中である: 信頼判定がまだ届いていないので、素のマウントが信頼チェック無しに
  // 登録してしまうプライマリについて「利用可」と答えず、保留にする。
  if (list === undefined || list.length === 0) {
    return options.capabilities.features?.includes(
      'dynamic_workspace_registration',
    )
      ? { kind: 'pending' }
      : { kind: 'legacy' };
  }
  // 【補足】cwd 不明、または同じ cwd のエントリが複数ある（曖昧）場合は提供しない。
  if (options.workspaceCwd === undefined) return { kind: 'none' };
  const matches = list.filter((entry) => entry.cwd === options.workspaceCwd);
  if (matches.length > 1) return { kind: 'none' };
  const entry = matches[0];
  // Registry lag: the session's workspace is not in the snapshot yet.
  // レジストリの遅延: セッションのワークスペースがまだスナップショットに無い。
  if (entry === undefined) return { kind: 'pending' };
  if (entry.kind === 'live' || entry.trusted !== true) {
    return { kind: 'none' };
  }
  return { kind: 'legacy' };
}

/**
 * Registration retries must warm the runtime that owns the session: the
 * legacy preheat route is bound to the primary workspace, so a secondary
 * session's cold child would never warm and every attempt would fail.
 *
 * 日本語
 * 登録の再試行では、そのセッションを所有するランタイムを温める（起動しておく）必要がある: 従来の
 * プリヒートルートはプライマリワークスペースに紐付いているので、セカンダリのセッションの未起動の
 * 子プロセスは決して温まらず、毎回の試行が失敗してしまう。
 * 【補足】戻り値は「呼ぶとリウォームを実行する関数」。selector が無ければプライマリ用の preheat、
 * あれば workspaceById/ByCwd(...).ensureRuntime() で該当ワークスペースのランタイムを起動する。
 */
export function createLocalFilesRewarm(options: {
  client: DaemonClient;
  selector: AcpWorkspaceSelector | undefined;
  preheat: () => Promise<unknown>;
}): () => Promise<void> {
  return async () => {
    const selector = options.selector;
    if (selector === undefined) {
      await options.preheat();
      return;
    }
    try {
      const workspace =
        selector.kind === 'id'
          ? options.client.workspaceById(selector.value)
          : options.client.workspaceByCwd(selector.value);
      await workspace.ensureRuntime();
    } catch (err) {
      // Only a daemon without the qualified route justifies the legacy
      // preheat; any other failure (spawn, timeout, unknown workspace) must
      // surface — retryRegister tolerates a failed re-warm, and silently
      // preheating the primary runtime for a secondary session is the exact
      // failure this function exists to prevent.
      // 従来のプリヒートにフォールバックしてよいのは、デーモンに修飾ルートが無い（404）場合だけ。
      // それ以外の失敗（起動失敗・タイムアウト・未知のワークスペース）は表に出さなければならない —
      // retryRegister はリウォームの失敗を許容するし、セカンダリセッションのためにプライマリのランタイムを
      // 黙ってプリヒートすることこそ、この関数が防ぐために存在する失敗そのものである。
      if (err instanceof DaemonHttpError && err.status === 404) {
        await options.preheat();
        return;
      }
      throw err;
    }
  };
}

export function LocalFilesControl({
  triggerClassName,
  portalContainer,
  workspaces,
}: LocalFilesControlProps) {
  const { t } = useI18n();
  const { baseUrl, token, capabilities, client } = useWorkspace();
  const actions = useWorkspaceActions();
  const sessionActions = useActions();
  const { sessionId, workspaceCwd, displayName } = useConnection();
  const [open, setOpen] = useState(false);
  // Own the toast dispatch scope: ownership must not be inferred from focus,
  // which can sit in a co-mounted shell or nowhere at all.
  // トーストの送り先スコープを自分で持つ: 所有者をフォーカスから推測してはならない。
  // フォーカスは同時にマウントされた別のシェルにあるかもしれないし、どこにも無いかもしれない。
  const toastScope = useWebShellPortalRoot();
  // 【補足】portalContainer が null（トリガーを置く場所が消えた）になったらポップオーバーを閉じる。
  useEffect(() => {
    if (portalContainer === null) setOpen(false);
  }, [portalContainer]);

  // The bare /acp socket lands on the primary mount, where a secondary
  // runtime's session cannot register; and an untrusted or live workspace
  // must withhold the bridge entirely instead of collapsing onto that mount.
  // 素の /acp ソケットはプライマリのマウントに着くが、そこではセカンダリランタイムのセッションは登録できない。
  // また信頼されていない・live のワークスペースは、そのマウントに潰すのではなくブリッジ自体を提供しない。
  const route = useMemo(
    () =>
      resolveLocalFilesWorkspaceRoute({
        capabilities,
        workspaces,
        workspaceCwd: workspaceCwd ?? undefined,
        sessionId: sessionId ?? undefined,
      }),
    [capabilities, workspaces, workspaceCwd, sessionId],
  );
  const workspaceSelector =
    route.kind === 'qualified' ? route.selector : undefined;
  // Preflight: a daemon that does not advertise the reverse channel cannot
  // host the bridge at all; pending snapshot and ineligible workspaces must
  // withhold instead of failing open onto the primary mount.
  // 事前チェック: 逆方向チャネルを公開していないデーモンはブリッジを一切ホストできない。
  // スナップショット待ちや対象外のワークスペースでは、プライマリマウントへ安全でない形で
  // 接続する（fail open）のではなく提供を控える。
  // 【補足】ここで決まった withheldBlocker は useLocalFilesBridge に渡され、パネルのブロッカー表示になる。
  const withheldBlocker =
    capabilities !== undefined &&
    !capabilities.features?.includes('client_mcp_over_ws')
      ? ('unsupported-daemon' as const)
      : route.kind === 'none'
        ? ('workspace-ineligible' as const)
        : route.kind === 'pending'
          ? ('workspace-resolving' as const)
          : undefined;

  // 【補足】ブリッジ登録の再試行時に呼ばれるリウォーム関数（5 秒タイムアウトで ACP をプリヒート）。
  const rewarm = useCallback(
    () =>
      createLocalFilesRewarm({
        client,
        selector: workspaceSelector,
        preheat: () => actions.preheatAcp(5_000),
      })(),
    [actions, client, workspaceSelector],
  );

  // 【補足】ブリッジ本体の状態機械（WebSocket 接続・ディレクトリ許可・MCP 登録）を管理するフック。
  // status.phase が LocalFilesPanel の表示を決める。
  const { status, connect, disconnect } = useLocalFilesBridge({
    sessionId,
    baseUrl,
    token,
    rewarm,
    workspaceSelector,
    withheldBlocker,
  });

  // A grant that fell back to `prompt` (e.g. after a reload) parks the bridge
  // in needs-gesture. Nothing outside the popover would report it, so notify
  // once per transition; the amber trigger dot keeps it discoverable after
  // the toast dismisses.
  // 許可が `prompt` に戻ってしまった場合（例: リロード後）、ブリッジは needs-gesture で待機する。
  // ポップオーバーの外では誰もそれを知らせないので、遷移ごとに 1 回通知する。トーストが消えた後も
  // 琥珀色のトリガードットで気付けるようにしている。
  // 【補足】needs-gesture: File System Access API の権限再付与にはユーザーのクリック操作が必須なため、
  // 自動再接続できずユーザー操作を待っている状態。
  const prevPhaseRef = useRef<LocalFilesPhase | undefined>(undefined);
  useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = status.phase;
    if (status.phase === 'needs-gesture' && prev !== 'needs-gesture') {
      requestToast(
        'warning',
        t('localFiles.gestureToast', { name: status.rootName ?? '' }),
        toastScope,
      );
    }
  }, [status.phase, status.rootName, t, toastScope]);

  const handleCopyCommand = useCallback(
    (command: string) => {
      void writeClipboardText(command).then(
        () => requestToast('success', t('localFiles.copied'), toastScope),
        () => requestToast('error', t('localFiles.copyFailed'), toastScope),
      );
    },
    [t, toastScope],
  );

  // Concrete SSH tunnel for the insecure-context blocker, when the daemon URL
  // is absolute. A relative base (same-origin) yields no command.
  // デーモン URL が絶対 URL の場合に、insecure-context ブロッカー用の具体的な SSH トンネルを作る。
  // 相対ベース（同一オリジン）ではコマンドを生成しない。
  const tunnelCommand = useMemo(
    () => deriveLocalFilesTunnelCommand(baseUrl),
    [baseUrl],
  );
  const tunnelLocalPort = useMemo(
    () => deriveLocalFilesTunnelLocalPort(baseUrl),
    [baseUrl],
  );
  // PowerShell cannot parse the POSIX env-prefix form; copy the syntax the
  // user's shell actually accepts.
  // PowerShell は POSIX の環境変数前置形式を解釈できないので、ユーザーのシェルが実際に受け付ける構文をコピーさせる。
  // 【補足】navigator.userAgentData は一部ブラウザのみの新 API のため、型を交差型（&）で拡張して読み、
  // 無ければ従来の navigator.platform にフォールバックする。
  const daemonCommand = useMemo(() => {
    const nav = navigator as Navigator & {
      userAgentData?: { platform?: string };
    };
    return deriveLocalFilesDaemonCommand(
      nav.userAgentData?.platform ?? nav.platform,
    );
  }, []);

  const dotClass = getLocalFilesDotClass(status);
  // The state is colour + a native tooltip, both invisible to assistive tech.
  // Expose it as a description (the accessible name stays the stable trigger
  // label so name-based queries and screen-reader naming are unchanged).
  // 状態は色とネイティブのツールチップで示されるが、どちらも支援技術からは見えない。
  // そこで説明（aria-describedby）として公開する（アクセシブル名は固定のトリガーラベルのままにし、
  // 名前ベースのクエリやスクリーンリーダーでの読み上げ名は変えない）。
  const stateDescription = getLocalFilesTooltip(status, t);
  const stateDescriptionId = useId();

  const control = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn('relative', triggerClassName)}
          aria-label={t('localFiles.trigger')}
          aria-describedby={stateDescriptionId}
          title={stateDescription}
        >
          <FolderOpenIcon size={16} strokeWidth={1.2} aria-hidden="true" />
          <span id={stateDescriptionId} className="sr-only">
            {stateDescription}
          </span>
          {dotClass ? (
            <span
              aria-hidden="true"
              className={cn(
                'absolute right-1 bottom-1 h-1.5 w-1.5 rounded-full',
                dotClass,
              )}
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80"
        data-web-shell-local-files-panel
      >
        <LocalFilesPanel
          status={status}
          onConnect={() => void connect()}
          onDisconnect={disconnect}
          onOpenInNewTab={() => {
            // The picker cannot run in a cross-origin frame, but it can in the
            // top-level document this one is framed inside.
            // ピッカーはクロスオリジンのフレーム内では動かないが、このページを埋め込んでいる
            // トップレベル文書（新しいタブ）なら動く。
            window.open(window.location.href, '_blank', 'noopener');
          }}
          onChangeDirectory={() => {
            void connect({ forcePicker: true }).then((result) => {
              // A failed re-pick keeps the running bridge connected, but the
              // click must not be silent (R1-5).
              // ディレクトリの選び直しに失敗しても動作中のブリッジは接続されたままだが、
              // クリックに対して何の反応もないのはいけない（R1-5）。
              if (result?.kind === 'repick-failed') {
                requestToast(
                  'error',
                  t('localFiles.changeDirectoryFailed'),
                  toastScope,
                );
              } else if (result?.kind === 'change-deferred') {
                // The grant is saved but the live bridge keeps serving the old
                // directory until the workspace verdict settles; say so.
                // 許可は保存されたが、ワークスペースの判定が確定するまで動作中のブリッジは古い
                // ディレクトリを提供し続ける。そのことを伝える。
                requestToast(
                  'info',
                  t('localFiles.changeDirectoryDeferred'),
                  toastScope,
                );
              }
            });
          }}
          sessionName={displayName}
          onNewSession={() => {
            // newSession reports its own failures through the notice system.
            // newSession は自身の失敗を通知システム経由で報告するので、ここでは握りつぶしてよい。
            void sessionActions.newSession().catch(() => {});
          }}
          onCopyCommand={handleCopyCommand}
          tunnelCommand={tunnelCommand}
          tunnelLocalPort={tunnelLocalPort}
          daemonCommand={daemonCommand}
        />
      </PopoverContent>
    </Popover>
  );
  // 【補足】portalContainer 未指定ならその場に描画、要素が渡されればそこへポータル描画、
  // null ならトリガーを描画しない（undefined と null を意図的に区別している）。
  return portalContainer === undefined
    ? control
    : portalContainer
      ? createPortal(control, portalContainer)
      : null;
}
