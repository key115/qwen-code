/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドバーの「このコンピューターを使う（Use this computer）」ボタンとポップオーバー。
// 閲覧者自身のマシン（macOS）で動く「デスクトップリレー」（node-repl-mcp desktop-relay。launchd に登録された
// ループバック 127.0.0.1:47821 のソケット）に依頼し、そのマシンの node_repl をデーモンの逆方向ツールチャネル
// （client_mcp_over_ws）経由で現在のセッションに貸し出す。これによりエージェントが Computer Use
// （画面操作・コード実行）を行えるようになる。接続ごとにローカル側のダイアログでユーザー承認が必要。
// 通信は desktop-relay/desktop-relay-client.ts（probe/connect/disconnect）が担う。
// 接続経路と提供可否の判定は LocalFilesControl.tsx の resolveLocalFilesWorkspaceRoute() を共用する。
// sidebar/WebShellSidebar.tsx から使われる。
// 【補足】文言は共通 i18n ではなくこのファイル内の COPY 辞書（en / zh-TW / zh-CN / ru）で持っている。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MonitorIcon } from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import {
  DESKTOP_RELAY_INSTALL_COMMAND,
  connectDesktopRelay,
  disconnectDesktopRelay,
  probeDesktopRelay,
  type DesktopRelayProbe,
} from '../desktop-relay/desktop-relay-client';
import { resolveLocalFilesWorkspaceRoute } from './LocalFilesControl';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { Spinner } from './ui/spinner';
import { cn } from '@/lib/utils';

// 【補足】画面上の状態（フェーズ）。checking=リレー検出中、permission-required=ブラウザのローカルネットワーク
// アクセス許可待ち、missing=リレー未インストール、unknown=状態不明（プローブ失敗が続いた）、idle=未接続、
// awaiting-approval=ローカルの承認ダイアログ待ち、other-session=別セッションに接続中、など。
export type DesktopRelayPhase =
  | 'unavailable'
  | 'needs-session'
  | 'checking'
  | 'permission-required'
  | 'missing'
  | 'unknown'
  | 'idle'
  | 'awaiting-approval'
  | 'connecting'
  | 'connected'
  | 'other-session'
  | 'failed';

export type DesktopRelayBlocker =
  | 'insecure-context'
  | 'unsupported-daemon'
  | 'workspace-ineligible'
  | 'workspace-resolving';

// 【補足】英語の文言辞書。`as const` によりキーと値がリテラル型として固定され、下の CopyKey 型の元になる。
const EN_COPY = {
  'desktopRelay.title': 'This computer',
  'desktopRelay.trigger': 'Use this computer',
  'desktopRelay.hint':
    'Lets this session run code on this computer and see and control its screen, for Computer Use. You approve each connection in a dialog on this computer.',
  'desktopRelay.connect': 'Connect this computer',
  'desktopRelay.disconnect': 'Disconnect',
  'desktopRelay.checkAgain': 'Check again',
  'desktopRelay.copy': 'Copy command',
  'desktopRelay.copied': 'Copied',
  'desktopRelay.setupHint':
    'If not installed, run this once in a terminal on this computer, then check again. If already installed, check browser connection errors. It registers a macOS launchd socket; nothing keeps running in the background.',
  'desktopRelay.approveHint':
    'Approve the request in the dialog that opened on this computer.',
  'desktopRelay.otherSessionHint':
    'This computer is connected to another session. Connecting here replaces that connection.',
  'desktopRelay.needsSessionHint':
    'Start a session first. The connection binds to exactly one session.',
  'desktopRelay.status.checking': 'Checking…',
  'desktopRelay.status.permissionRequired': 'Browser permission required',
  'desktopRelay.status.missing': 'Relay not detected',
  'desktopRelay.status.unknown': 'Connection status unknown',
  'desktopRelay.unknownHint':
    'If previously connected, that session may still control this computer. To request a local disconnect without the browser or network, run the installed relay in a terminal on this computer (for a custom installation, adjust the executable path and add --home <dir>):',
  'desktopRelay.status.idle': 'Not connected',
  'desktopRelay.status.awaitingApproval': 'Waiting for approval',
  'desktopRelay.status.connecting': 'Connecting…',
  'desktopRelay.status.connected': 'Connected',
  'desktopRelay.status.otherSession': 'In use by another session',
  'desktopRelay.status.failed': 'Failed',
  'desktopRelay.status.unavailable': 'Unavailable here',
  'desktopRelay.status.needsSession': 'Waiting for a session',
  'desktopRelay.blocker.insecureContext':
    'Browsers only let a secure page reach this computer. Open the Web Shell over https, or forward the daemon port with SSH and open http://localhost:<port>.',
  'desktopRelay.blocker.unsupportedDaemon':
    'This daemon does not advertise the reverse tool channel (client_mcp_over_ws). Start it with QWEN_SERVE_CLIENT_MCP_OVER_WS=1.',
  'desktopRelay.blocker.workspaceIneligible':
    "This conversation's workspace cannot use this computer (untrusted or live workspace).",
  'desktopRelay.blocker.workspaceResolving':
    'Which workspace this conversation belongs to is not known yet.',
  'desktopRelay.permissionHint':
    'Allow local network access for this site in the browser prompt or site settings, then check again.',
  'desktopRelay.error.denied': 'The request was declined on this computer.',
  'desktopRelay.error.unreachable':
    'Could not reach the desktop relay on this computer.',
} as const;

const COPY = {
  en: EN_COPY,
  'zh-TW': {
    'desktopRelay.title': '這臺電腦',
    'desktopRelay.trigger': '使用這臺電腦',
    'desktopRelay.hint':
      '讓當前會話在這臺電腦上執行程式碼、檢視並操作螢幕，用於 Computer Use。每次連線都要在這臺電腦彈出的對話方塊裡確認。',
    'desktopRelay.connect': '連線這臺電腦',
    'desktopRelay.disconnect': '斷開',
    'desktopRelay.checkAgain': '重新檢測',
    'desktopRelay.copy': '複製命令',
    'desktopRelay.copied': '已複製',
    'desktopRelay.setupHint':
      '若尚未安裝，請在這臺電腦的終端裡執行下面的命令，然後重新檢測；若已安裝，請檢查瀏覽器的連線錯誤。它註冊一個 macOS launchd socket，平時沒有程序在後臺執行。',
    'desktopRelay.approveHint': '請在這臺電腦彈出的對話方塊裡確認。',
    'desktopRelay.otherSessionHint':
      '這臺電腦已連線到另一個會話。在這裡連線會替換那個連線。',
    'desktopRelay.needsSessionHint': '請先建立一個會話。連線只繫結一個會話。',
    'desktopRelay.status.checking': '檢測中…',
    'desktopRelay.status.permissionRequired': '需要瀏覽器權限',
    'desktopRelay.status.missing': '未檢測到中繼',
    'desktopRelay.status.unknown': '連線狀態未知',
    'desktopRelay.unknownHint':
      '如果此前連線過，該會話可能仍能操作這臺電腦。可在這臺電腦的終端執行已安裝的中繼，請求本地斷開，無需瀏覽器或網路（自定義安裝路徑請替換命令路徑並新增 --home <目錄>）：',
    'desktopRelay.status.idle': '未連線',
    'desktopRelay.status.awaitingApproval': '等待確認',
    'desktopRelay.status.connecting': '連線中…',
    'desktopRelay.status.connected': '已連線',
    'desktopRelay.status.otherSession': '被其他會話使用中',
    'desktopRelay.status.failed': '連線失敗',
    'desktopRelay.status.unavailable': '當前環境不可用',
    'desktopRelay.status.needsSession': '等待會話',
    'desktopRelay.blocker.insecureContext':
      '瀏覽器只允許安全頁面訪問這臺電腦。請透過 https 訪問 Web Shell，或用 SSH 轉發 daemon 埠後開啟 http://localhost:<port>。',
    'desktopRelay.blocker.unsupportedDaemon':
      '該 daemon 未啟用反向工具通道（client_mcp_over_ws）。請以 QWEN_SERVE_CLIENT_MCP_OVER_WS=1 啟動它。',
    'desktopRelay.blocker.workspaceIneligible':
      '該會話的工作區不能使用這臺電腦（不受信任或 live 工作區）。',
    'desktopRelay.blocker.workspaceResolving': '尚不能確定該會話所屬的工作區。',
    'desktopRelay.permissionHint':
      '請在瀏覽器提示或網站設定中允許本地網路訪問，然後重新檢測。',
    'desktopRelay.error.denied': '請求在這臺電腦上被拒絕。',
    'desktopRelay.error.unreachable': '無法連線到這臺電腦上的桌面中繼。',
  },
  'zh-CN': {
    'desktopRelay.title': '这台电脑',
    'desktopRelay.trigger': '使用这台电脑',
    'desktopRelay.hint':
      '让当前会话在这台电脑上运行代码、查看并操作屏幕，用于 Computer Use。每次连接都要在这台电脑弹出的对话框里确认。',
    'desktopRelay.connect': '连接这台电脑',
    'desktopRelay.disconnect': '断开',
    'desktopRelay.checkAgain': '重新检测',
    'desktopRelay.copy': '复制命令',
    'desktopRelay.copied': '已复制',
    'desktopRelay.setupHint':
      '若尚未安装，请在这台电脑的终端里运行下面的命令，然后重新检测；若已安装，请检查浏览器的连接错误。它注册一个 macOS launchd socket，平时没有进程在后台运行。',
    'desktopRelay.approveHint': '请在这台电脑弹出的对话框里确认。',
    'desktopRelay.otherSessionHint':
      '这台电脑已连接到另一个会话。在这里连接会替换那个连接。',
    'desktopRelay.needsSessionHint': '请先创建一个会话。连接只绑定一个会话。',
    'desktopRelay.status.checking': '检测中…',
    'desktopRelay.status.permissionRequired': '需要浏览器权限',
    'desktopRelay.status.missing': '未检测到中继',
    'desktopRelay.status.unknown': '连接状态未知',
    'desktopRelay.unknownHint':
      '如果此前连接过，该会话可能仍能操作这台电脑。可在这台电脑的终端运行已安装的中继，请求本地断开，无需浏览器或网络（自定义安装路径请替换命令路径并添加 --home <目录>）：',
    'desktopRelay.status.idle': '未连接',
    'desktopRelay.status.awaitingApproval': '等待确认',
    'desktopRelay.status.connecting': '连接中…',
    'desktopRelay.status.connected': '已连接',
    'desktopRelay.status.otherSession': '被其他会话使用中',
    'desktopRelay.status.failed': '连接失败',
    'desktopRelay.status.unavailable': '当前环境不可用',
    'desktopRelay.status.needsSession': '等待会话',
    'desktopRelay.blocker.insecureContext':
      '浏览器只允许安全页面访问这台电脑。请通过 https 访问 Web Shell，或用 SSH 转发 daemon 端口后打开 http://localhost:<port>。',
    'desktopRelay.blocker.unsupportedDaemon':
      '该 daemon 未启用反向工具通道（client_mcp_over_ws）。请以 QWEN_SERVE_CLIENT_MCP_OVER_WS=1 启动它。',
    'desktopRelay.blocker.workspaceIneligible':
      '该会话的工作区不能使用这台电脑（不受信任或 live 工作区）。',
    'desktopRelay.blocker.workspaceResolving': '尚不能确定该会话所属的工作区。',
    'desktopRelay.permissionHint':
      '请在浏览器提示或网站设置中允许本地网络访问，然后重新检测。',
    'desktopRelay.error.denied': '请求在这台电脑上被拒绝。',
    'desktopRelay.error.unreachable': '无法连接到这台电脑上的桌面中继。',
  },
  ru: {
    'desktopRelay.title': 'Этот компьютер',
    'desktopRelay.trigger': 'Использовать этот компьютер',
    'desktopRelay.hint':
      'Позволяет этой сессии выполнять код на этом компьютере, видеть и управлять его экраном — для Computer Use. Каждое подключение вы подтверждаете в диалоге на этом компьютере.',
    'desktopRelay.connect': 'Подключить этот компьютер',
    'desktopRelay.disconnect': 'Отключить',
    'desktopRelay.checkAgain': 'Проверить снова',
    'desktopRelay.copy': 'Скопировать команду',
    'desktopRelay.copied': 'Скопировано',
    'desktopRelay.setupHint':
      'Если не установлено, один раз выполните это в терминале на этом компьютере, затем проверьте снова. Если уже установлено, проверьте ошибки подключения браузера. Регистрируется macOS launchd socket; в фоне ничего не остаётся работать.',
    'desktopRelay.approveHint':
      'Подтвердите запрос в диалоге, который открылся на этом компьютере.',
    'desktopRelay.otherSessionHint':
      'Этот компьютер подключён к другой сессии. Подключение здесь заменит то соединение.',
    'desktopRelay.needsSessionHint':
      'Сначала запустите сессию. Подключение привязывается ровно к одной сессии.',
    'desktopRelay.status.checking': 'Проверка…',
    'desktopRelay.status.permissionRequired': 'Требуется разрешение браузера',
    'desktopRelay.status.missing': 'Реле не обнаружено',
    'desktopRelay.status.unknown': 'Статус подключения неизвестен',
    'desktopRelay.unknownHint':
      'Если ранее было подключение, та сессия всё ещё может управлять этим компьютером. Чтобы запросить локальное отключение без браузера или сети, запустите установленное реле в терминале на этом компьютере (для своей установки скорректируйте путь к исполняемому файлу и добавьте --home <dir>):',
    'desktopRelay.status.idle': 'Не подключено',
    'desktopRelay.status.awaitingApproval': 'Ожидание подтверждения',
    'desktopRelay.status.connecting': 'Подключение…',
    'desktopRelay.status.connected': 'Подключено',
    'desktopRelay.status.otherSession': 'Используется другой сессией',
    'desktopRelay.status.failed': 'Ошибка',
    'desktopRelay.status.unavailable': 'Здесь недоступно',
    'desktopRelay.status.needsSession': 'Ожидание сессии',
    'desktopRelay.blocker.insecureContext':
      'Браузеры разрешают доступ к этому компьютеру только с защищённой страницы. Откройте Web Shell по https или перенаправьте порт демона через SSH и откройте http://localhost:<port>.',
    'desktopRelay.blocker.unsupportedDaemon':
      'Этот демон не объявляет обратный канал инструментов (client_mcp_over_ws). Запустите его с QWEN_SERVE_CLIENT_MCP_OVER_WS=1.',
    'desktopRelay.blocker.workspaceIneligible':
      'Рабочая область этого разговора не может использовать этот компьютер (недоверенная или live-область).',
    'desktopRelay.blocker.workspaceResolving':
      'Пока неизвестно, к какой рабочей области относится этот разговор.',
    'desktopRelay.permissionHint':
      'Разрешите доступ к локальной сети для этого сайта в запросе браузера или в настройках сайта, затем проверьте снова.',
    'desktopRelay.error.denied': 'Запрос был отклонён на этом компьютере.',
    'desktopRelay.error.unreachable':
      'Не удалось связаться с настольным реле на этом компьютере.',
  },
} as const;

// 【補足】`keyof (typeof COPY)['en']` で英語辞書のキー名のユニオン型を得る。存在しないキーを渡すとコンパイルエラーになる。
type CopyKey = keyof (typeof COPY)['en'];

// 【補足】現在の UI 言語に応じた文言取得関数を返すフック。useCallback で関数の同一性を保ち、
// 依存する側（connect など）の再生成を抑える。
function useDesktopRelayCopy(): (key: CopyKey) => string {
  const { language } = useI18n();
  // The provider is typed to the shipped languages, but the runtime value is
  // not checked: a locale without a dictionary must fall back to English
  // instead of crashing the whole shell on the first lookup.
  // プロバイダーの型上は同梱言語に限定されているが、実行時の値は検査されていない: 辞書の無いロケールでは、
  // 最初の参照でシェル全体をクラッシュさせるのではなく英語にフォールバックしなければならない。
  const copy = COPY[language] ?? COPY.en;
  return useCallback((key: CopyKey) => copy[key], [copy]);
}

// 【補足】deriveDesktopRelayStatus() の結果。canDisconnect は、フェーズ上は切断ボタンを出さない状態でも
// リレーが接続中（live）なら切断できるようにするためのフラグ。
export interface DesktopRelayStatus {
  phase: DesktopRelayPhase;
  blocker?: DesktopRelayBlocker;
  message?: string;
  canDisconnect?: boolean;
}

const STATUS_KEY: Record<DesktopRelayPhase, CopyKey> = {
  unavailable: 'desktopRelay.status.unavailable',
  'needs-session': 'desktopRelay.status.needsSession',
  checking: 'desktopRelay.status.checking',
  'permission-required': 'desktopRelay.status.permissionRequired',
  missing: 'desktopRelay.status.missing',
  unknown: 'desktopRelay.status.unknown',
  idle: 'desktopRelay.status.idle',
  'awaiting-approval': 'desktopRelay.status.awaitingApproval',
  connecting: 'desktopRelay.status.connecting',
  connected: 'desktopRelay.status.connected',
  'other-session': 'desktopRelay.status.otherSession',
  failed: 'desktopRelay.status.failed',
};

const BLOCKER_KEY: Record<DesktopRelayBlocker, CopyKey> = {
  'insecure-context': 'desktopRelay.blocker.insecureContext',
  'unsupported-daemon': 'desktopRelay.blocker.unsupportedDaemon',
  'workspace-ineligible': 'desktopRelay.blocker.workspaceIneligible',
  'workspace-resolving': 'desktopRelay.blocker.workspaceResolving',
};

// 【補足】BUSY=スピナーを出すフェーズ、CAN_CONNECT=接続ボタンを出すフェーズ、CAN_DISCONNECT=切断ボタンを出すフェーズ。
const BUSY: readonly DesktopRelayPhase[] = [
  'checking',
  'awaiting-approval',
  'connecting',
];
const CAN_CONNECT: readonly DesktopRelayPhase[] = [
  'idle',
  'failed',
  'other-session',
];
const CAN_DISCONNECT: readonly DesktopRelayPhase[] = [
  'unknown',
  'connecting',
  'connected',
  'other-session',
];

// 【補足】URL を正規化して比較する（末尾スラッシュや大文字小文字の差を吸収）。解析できなければ文字列比較。
function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).toString() === new URL(b).toString();
  } catch {
    return a === b;
  }
}

// 【補足】画面側で保持する観測結果。プローブ結果に加え、「失敗が続いて状態が分からない」を表す unknown を持つ。
type DesktopRelayObservation = DesktopRelayProbe | { kind: 'unknown' };

// 【補足】リレーが何らかのセッションに対して接続処理中/接続済み（live）かどうか。
function isLiveProbe(probe: DesktopRelayObservation | undefined): boolean {
  const phase = probe?.kind === 'ready' ? probe.active?.phase : undefined;
  return (
    phase === 'connecting' || phase === 'registering' || phase === 'connected'
  );
}

/**
 * Consecutive inconclusive probes a retained live observation may survive.
 * Retention keeps the revoke control across a transient probe failure, but the
 * observation then becomes unknown, not proof that the relay has stopped.
 *
 * 日本語
 * 保持している live の観測結果が、決定的でないプローブ（失敗）を何回連続まで耐えられるか。
 * 保持することで一時的なプローブ失敗の間も取り消し（切断）操作を残せるが、その後の観測は
 * 「リレーが停止した証拠」ではなく unknown（不明）になる。
 */
const MAX_INCONCLUSIVE_PROBES = 3;

// 【補足】新しいプローブ結果が ready でない（missing / permission-required 等の失敗）とき、直前が live か unknown なら
// すぐには上書きせず、連続失敗が MAX_INCONCLUSIVE_PROBES 回未満の間は直前の観測を保持する。
// 上限に達したら unknown にする。これにより一時的な失敗で「切断」ボタンが消え、接続中のリレーを
// 止められなくなる事態を防ぐ（安全側の設計）。
export function retainLiveDesktopRelayProbe(
  previous: DesktopRelayObservation | undefined,
  next: DesktopRelayProbe,
  inconclusiveProbes = 0,
): DesktopRelayObservation {
  if (
    next.kind !== 'ready' &&
    previous &&
    (isLiveProbe(previous) || previous.kind === 'unknown')
  ) {
    return inconclusiveProbes < MAX_INCONCLUSIVE_PROBES
      ? previous
      : { kind: 'unknown' };
  }
  return next;
}

/** Maps what the relay reports onto what this session can do next. （リレーの報告内容を、このセッションが次に取れる操作（画面フェーズ）に対応付ける） */
// 【補足】判定の優先順位:
//   1. 観測が unknown → unknown（切断可）
//   2. ブロッカーあり → unavailable（live なら切断可）
//   3. セッションやデーモン URL が無い → needs-session
//   4. 承認待ち → awaiting-approval、エラーあり → failed
//   5. 未プローブ → checking、権限必要 → permission-required、未インストール → missing
//   6. リレーの接続先が「このセッション + このデーモン」なら connected / connecting / failed
//   7. 別のセッションで live なら other-session、それ以外は idle
export function deriveDesktopRelayStatus(input: {
  blocker: DesktopRelayBlocker | undefined;
  sessionId: string | undefined;
  daemonUrl: string | undefined;
  probe: DesktopRelayObservation | undefined;
  awaitingApproval: boolean;
  error: string | undefined;
}): DesktopRelayStatus {
  const active = input.probe?.kind === 'ready' ? input.probe.active : undefined;
  const live =
    active !== undefined &&
    (active.phase === 'connecting' ||
      active.phase === 'registering' ||
      active.phase === 'connected');
  if (input.probe?.kind === 'unknown')
    return { phase: 'unknown', canDisconnect: true };
  if (input.blocker !== undefined) {
    return {
      phase: 'unavailable',
      blocker: input.blocker,
      ...(live ? { canDisconnect: true } : {}),
    };
  }
  if (!input.sessionId || !input.daemonUrl)
    return { phase: 'needs-session', ...(live ? { canDisconnect: true } : {}) };
  if (input.awaitingApproval) return { phase: 'awaiting-approval' };
  if (input.error !== undefined)
    return {
      phase: 'failed',
      message: input.error,
      ...(live ? { canDisconnect: true } : {}),
    };
  if (input.probe === undefined) return { phase: 'checking' };
  if (input.probe.kind === 'permission-required') {
    return { phase: 'permission-required' };
  }
  if (input.probe.kind === 'missing') return { phase: 'missing' };
  if (
    active !== undefined &&
    active.sessionId === input.sessionId &&
    sameUrl(active.daemonUrl, input.daemonUrl)
  ) {
    if (active.phase === 'connected') return { phase: 'connected' };
    if (live) return { phase: 'connecting' };
    if (active.phase === 'failed') {
      return { phase: 'failed', message: active.message };
    }
  } else if (live) {
    return { phase: 'other-session' };
  }
  return { phase: 'idle' };
}

export interface DesktopRelayPanelProps {
  status: DesktopRelayStatus;
  installCommand: string;
  copied: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onCheckAgain: () => void;
  onCopyCommand: () => void;
}

/** The popover body, prop-driven so every phase is testable without a daemon. （ポップオーバー本文。props 駆動なのでデーモン無しで全フェーズをテストできる） */
// 【補足】unknown と missing のときは、ブラウザやネットワーク無しでローカル切断を要求するコマンド
// （node-repl-mcp desktop-relay disconnect）を表示する。missing ではさらにインストールコマンドとコピーボタンを出す。
export function DesktopRelayPanel({
  status,
  installCommand,
  copied,
  onConnect,
  onDisconnect,
  onCheckAgain,
  onCopyCommand,
}: DesktopRelayPanelProps) {
  const t = useDesktopRelayCopy();
  const { phase } = status;
  const canDisconnect = status.canDisconnect || CAN_DISCONNECT.includes(phase);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        {BUSY.includes(phase) ? <Spinner /> : null}
        <h2 className="text-sm font-medium">{t('desktopRelay.title')}</h2>
        <span className="ml-auto text-xs text-muted-foreground">
          {t(STATUS_KEY[phase])}
        </span>
      </div>

      <p className="text-xs text-muted-foreground">{t('desktopRelay.hint')}</p>

      {phase === 'unavailable' && status.blocker ? (
        <p className="text-xs text-muted-foreground">
          {t(BLOCKER_KEY[status.blocker])}
        </p>
      ) : null}

      {phase === 'needs-session' ? (
        <p className="text-xs text-muted-foreground">
          {t('desktopRelay.needsSessionHint')}
        </p>
      ) : null}

      {phase === 'unknown' || phase === 'missing' ? (
        <div className="flex flex-col gap-2" role="alert">
          <p className="text-xs text-muted-foreground">
            {t('desktopRelay.unknownHint')}
          </p>
          <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-xs">
            ~/.qwen/desktop-relay/node_modules/.bin/node-repl-mcp desktop-relay
            disconnect
          </code>
          {phase === 'unknown' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCheckAgain}
            >
              {t('desktopRelay.checkAgain')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {phase === 'missing' ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            {t('desktopRelay.setupHint')}
          </p>
          <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-xs">
            {installCommand}
          </code>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCopyCommand}
            >
              {copied ? t('desktopRelay.copied') : t('desktopRelay.copy')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCheckAgain}
            >
              {t('desktopRelay.checkAgain')}
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'permission-required' ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-xs text-muted-foreground">
            {t('desktopRelay.permissionHint')}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCheckAgain}
          >
            {t('desktopRelay.checkAgain')}
          </Button>
        </div>
      ) : null}

      {phase === 'awaiting-approval' ? (
        <p className="text-xs text-muted-foreground">
          {t('desktopRelay.approveHint')}
        </p>
      ) : null}

      {phase === 'other-session' ? (
        <p className="text-xs text-muted-foreground">
          {t('desktopRelay.otherSessionHint')}
        </p>
      ) : null}

      {phase === 'failed' ? (
        <p className="text-xs text-destructive" role="alert">
          {status.message ?? t('desktopRelay.error.unreachable')}
        </p>
      ) : null}

      {CAN_CONNECT.includes(phase) || canDisconnect ? (
        <div className="flex gap-2">
          {CAN_CONNECT.includes(phase) ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onConnect}
            >
              {t('desktopRelay.connect')}
            </Button>
          ) : null}
          {canDisconnect ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDisconnect}
            >
              {t('desktopRelay.disconnect')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface DesktopRelayControlProps {
  /** Class for the trigger, supplied by the sidebar so it matches its neighbours. （トリガーのクラス。サイドバーが渡し、隣のボタンと見た目を揃える） */
  triggerClassName: string;
  portalContainer?: HTMLElement | null;
  workspaces?: readonly DaemonWorkspaceCapability[];
  // 【補足】false の場合、接続中（watching）でない限りボタン自体を描画せず、プローブも行わない。
  showWhenIdle?: boolean;
}

/**
 * "Use this computer": asks the relay on the viewer's computer to lend its
 * node_repl to this session over the daemon's reverse tool channel.
 *
 * 日本語
 * 「このコンピューターを使う」: 閲覧者のコンピューター上のリレーに、そのマシンの node_repl を
 * デーモンの逆方向ツールチャネル経由でこのセッションに貸し出すよう依頼する。
 */
export function DesktopRelayControl({
  triggerClassName,
  portalContainer,
  workspaces,
  showWhenIdle = true,
}: DesktopRelayControlProps) {
  const t = useDesktopRelayCopy();
  const { baseUrl, token, capabilities } = useWorkspace();
  const { sessionId, workspaceCwd } = useConnection();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (portalContainer === null) setOpen(false);
  }, [portalContainer]);
  const [probe, setProbe] = useState<DesktopRelayObservation | undefined>(
    undefined,
  );
  const [awaitingApproval, setAwaitingApproval] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState(false);

  // Same routing and withholding rules as the local-files bridge, which uses
  // the same reverse channel.
  // 同じ逆方向チャネルを使うローカルファイルのブリッジと同じ、経路決定と提供抑止のルールを使う。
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
  // Browsers only let a secure page reach a loopback address.
  // ブラウザはセキュアなページ（https または localhost）からしかループバックアドレスへの通信を許さない。
  const blocker: DesktopRelayBlocker | undefined =
    typeof window !== 'undefined' && !window.isSecureContext
      ? 'insecure-context'
      : capabilities !== undefined &&
          !capabilities.features?.includes('client_mcp_over_ws')
        ? 'unsupported-daemon'
        : route.kind === 'none'
          ? 'workspace-ineligible'
          : route.kind === 'pending'
            ? 'workspace-resolving'
            : undefined;
  // 【補足】baseUrl が相対（同一オリジン）でも、リレーに渡せるようページの URL を基準に絶対 URL 化する。
  const daemonUrl = useMemo(() => {
    try {
      return new URL(baseUrl || '/', window.location.href).toString();
    } catch {
      return undefined;
    }
  }, [baseUrl]);

  // Connect-flow state belongs to the session and daemon it was raised against;
  // without this, switching either one shows the previous session's pending
  // dialog or its stale error.
  // 接続フローの状態は、それを開始したセッションとデーモンに属する。これが無いと、どちらかを切り替えたときに
  // 前のセッションの承認待ちダイアログや古いエラーが表示されてしまう。
  // 【補足】切り替え時・アンマウント時には進行中の接続要求を AbortController で中断する。
  const pendingConnect = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setAwaitingApproval(false);
    setError(undefined);
    return () => pendingConnect.current?.abort();
  }, [sessionId, daemonUrl]);

  const status = deriveDesktopRelayStatus({
    blocker,
    sessionId: sessionId ?? undefined,
    daemonUrl,
    probe,
    awaitingApproval,
    error,
  });

  // A ref rather than state: `refresh` is memoized with no dependencies, and
  // counting in state would reset the poll interval on every probe.
  // state ではなく ref にする: `refresh` は依存なしでメモ化されており、state で数えるとプローブのたびに
  // ポーリング間隔（setInterval）がリセットされてしまう。
  const inconclusiveProbes = useRef(0);

  const refresh = useCallback(async () => {
    const next = await probeDesktopRelay();
    const failures = inconclusiveProbes.current;
    setProbe((previous) =>
      retainLiveDesktopRelayProbe(previous, next, failures),
    );
    inconclusiveProbes.current =
      next.kind === 'ready' ? 0 : inconclusiveProbes.current + 1;
  }, []);

  // Probe only when someone looks, or while a connection is live: an
  // unprompted request to a loopback port can raise the browser's
  // local-network permission prompt. Every probe starts a short process on
  // the computer, so a steady connection is checked rarely.
  // 誰かが見ているとき、または接続が live の間だけプローブする: 求められていないループバックポートへの
  // リクエストは、ブラウザのローカルネットワーク許可プロンプトを出してしまうことがある。
  // また各プローブはコンピューター上で短いプロセスを起動するので、安定した接続はたまにしか確認しない。
  // 【補足】間隔: ポップオーバーを開いている or 接続処理中 → 3 秒、live を見守るだけ → 30 秒、それ以外 → 停止(0)。
  const watching =
    status.canDisconnect || CAN_DISCONNECT.includes(status.phase);
  const interval =
    !showWhenIdle && !watching
      ? 0
      : open || status.phase === 'connecting'
        ? 3_000
        : watching
          ? 30_000
          : 0;
  useEffect(() => {
    if (interval === 0) return;
    void refresh();
    const timer = setInterval(() => void refresh(), interval);
    return () => clearInterval(timer);
  }, [interval, refresh]);

  // 【補足】接続処理: リレーに接続を依頼し（ローカルで承認ダイアログが出る）、結果が返るまで awaiting-approval を表示する。
  // 途中でセッションが切り替わる等で中断された場合（signal.aborted）は結果を捨てる。
  // 失敗コード denied（拒否）/ unreachable（到達不可）は専用文言に変換し、最後に状態を再プローブする。
  const connect = useCallback(async () => {
    if (!sessionId || !daemonUrl) return;
    setError(undefined);
    setAwaitingApproval(true);
    pendingConnect.current?.abort();
    const controller = new AbortController();
    pendingConnect.current = controller;
    const result = await connectDesktopRelay(
      {
        daemonUrl,
        sessionId,
        ...(token ? { token } : {}),
        ...(route.kind === 'qualified' ? { workspace: route.selector } : {}),
      },
      undefined,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    setAwaitingApproval(false);
    if (!result.ok) {
      setError(
        result.code === 'denied'
          ? t('desktopRelay.error.denied')
          : result.code === 'unreachable'
            ? t('desktopRelay.error.unreachable')
            : (result.message ?? result.code),
      );
    }
    await refresh();
  }, [daemonUrl, refresh, route, sessionId, t, token]);

  const disconnect = useCallback(async () => {
    setError(undefined);
    const revoked = await disconnectDesktopRelay();
    // Drop the last observation only once the relay confirms the revocation:
    // clearing it on failure would report a revoke that never arrived and leave
    // no way to retry.
    // リレーが取り消しを確認した場合に限って最後の観測結果を破棄する: 失敗時にも消してしまうと、
    // 実際には届いていない取り消しを成功したかのように表示し、再試行の手段もなくなってしまう。
    if (revoked) setProbe(undefined);
    else setError(t('desktopRelay.error.unreachable'));
    await refresh();
  }, [refresh, t]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(DESKTOP_RELAY_INSTALL_COMMAND);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      // The command stays on screen to copy by hand.
      // コマンドは画面に残っているので、手でコピーできる（クリップボード失敗は無視する）。
    }
  }, []);

  // 【補足】フックはすべて上で呼び終えているので、ここでの早期 return は Rules of Hooks に違反しない。
  if (!showWhenIdle && !watching) return null;

  const control = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn('relative', triggerClassName)}
          aria-label={t('desktopRelay.trigger')}
          title={t('desktopRelay.trigger')}
        >
          <MonitorIcon size={16} strokeWidth={1.2} aria-hidden="true" />
          {watching ? (
            <span
              aria-hidden="true"
              className={cn(
                'absolute right-1 bottom-1 h-1.5 w-1.5 rounded-full',
                status.phase === 'connected'
                  ? 'bg-primary'
                  : 'bg-muted-foreground',
              )}
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80"
        data-web-shell-desktop-relay-panel
      >
        <DesktopRelayPanel
          status={status}
          installCommand={DESKTOP_RELAY_INSTALL_COMMAND}
          copied={copied}
          onConnect={() => void connect()}
          onDisconnect={() => void disconnect()}
          onCheckAgain={() => {
            setError(undefined);
            void refresh();
          }}
          onCopyCommand={() => void copy()}
        />
      </PopoverContent>
    </Popover>
  );
  return portalContainer === undefined
    ? control
    : portalContainer
      ? createPortal(control, portalContainer)
      : null;
}
