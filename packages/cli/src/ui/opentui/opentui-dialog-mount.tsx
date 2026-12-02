/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dialog mounting for the OpenTUI backend (Batch 5 slice 2).
 *
 * Maps one {@link OpenTuiDialogRequest} (produced by the slash dispatcher via
 * `routeDialogToOpenTui`) to the matching Batch-4 dialog component, wiring its
 * data (through `dialog-data.ts` builders) and its callbacks (through the
 * injected host / shell seams). The app-shell renders this as
 * `<OpenTuiDialogMount key={request.dialog} …/>` so dialog-local state
 * (permissions list, mcp inventory, extension rows, model error) resets on
 * every dialog change — every React hook here therefore runs unconditionally
 * and gates on `request.dialog` internally.
 *
 * Not ink `AppContainer`'s `dialogOpen` switch verbatim: several dialogs here
 * resolve through `onSelect` rather than a shared `onClose`, so the close/apply
 * handling is per-case.
 *
 * 日本語
 * OpenTUI バックエンドのダイアログ表示処理（Batch 5 の第 2 スライス）。
 *
 * 1 つの {@link OpenTuiDialogRequest}（スラッシュコマンドのディスパッチャーが
 * `routeDialogToOpenTui` で生成する）を、対応する Batch 4 のダイアログコンポーネントへ
 * 対応付ける。その際、データは `dialog-data.ts` の組み立て関数で用意し、コールバックは
 * 注入されたホスト / シェルとの接合点へ配線する。app-shell はこれを
 * `<OpenTuiDialogMount key={request.dialog} …/>` として描画するので、ダイアログ固有の状態
 * （権限一覧、MCP の一覧、拡張機能の行、モデル選択のエラー）はダイアログが切り替わるたびに
 * リセットされる。そのため、ここの React フックはすべて無条件に実行され、内部で
 * `request.dialog` を見て処理を絞る。
 *
 * ink の `AppContainer` の `dialogOpen` による分岐をそのまま写したものではない。ここでは
 * 共通の `onClose` ではなく `onSelect` で完了するダイアログがいくつかあるため、閉じる/適用する
 * 処理はケースごとに書いている。
 *
 * 【補足】このファイルの役割: `/theme`・`/model`・`/mcp`・`/permissions`・`/help` などの
 * スラッシュコマンドが開くダイアログの「振り分け役」。opentui-app-shell.tsx の OpenTuiAppShell
 * から描画される。request.dialog は判別可能なユニオン型（discriminated union）で、switch の
 * 各 case 内では TypeScript がその種類固有のフィールド（request.mode など）に型を絞り込む。
 * default の `const unhandled: never = request;` は網羅性チェックで、ダイアログ種類を追加して
 * case を書き忘れるとコンパイルエラーになる。
 * 【補足】key={request.dialog} は React の慣用句で、key が変わるとコンポーネントは別物として
 * 作り直される（state が初期化される）。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type {
  ApprovalMode,
  Config,
  SessionListItem,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings, SettingScope } from '../../config/settings.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { reloadPluginsRuntime } from '../../config/extension-runtime-reload.js';
import type { StatusLineState } from '../hooks/useStatusLine.js';
import { useSubscriptionSignedIn } from '../hooks/use-subscription-command-visibility.js';
import type { SlashCommand } from '../commands/types.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import type { OpenTuiAppHost } from './opentui-host.js';
import { toOriginalKey } from './key-map.js';
import { t } from '../../i18n/index.js';
import {
  MessageType,
  type HistoryItemError,
  type HistoryItemInfo,
} from '../types.js';
import { HelpOverlay } from './help-overlay.js';
import {
  buildHelpCommandsLines,
  buildHelpCustomCommandLines,
  computeHelpBodyRows,
  helpCommandWindowRows,
  helpScrollMax,
  HELP_TABS,
  type HelpTab,
} from './help-content.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import {
  applyThemeSelection,
  applyMcpServerAction,
  applyModelSelection,
  addPermissionRule,
  addWorkspaceDirectory,
  buildExtensionRows,
  buildMcpServers,
  buildModelEntries,
  buildPermissionsData,
  computeModelDialogInitialKey,
  deletePermissionRule,
  enrichMcpOAuthState,
  getMcpServerResources,
  getMcpServerTools,
  removeWorkspaceDirectory,
  applyExtensionFavorite,
  applyExtensionScopeChange,
  applyExtensionToggle,
  applyExtensionUninstall,
  applyExtensionUpdate,
  applyExtensionUpdateCheck,
} from './dialog-data.js';
import { OpenTuiThemeDialog } from './dialogs-theme.js';
import { OpenTuiSettingsDialog } from './dialogs-settings.js';
import { OpenTuiModelDialog } from './dialogs-model.js';
import {
  OpenTuiExtensionsDialog,
  type ExtensionDetailAction,
  type ExtensionsStatusMessage,
  type ExtensionsTab,
  type ExtensionRow,
  type OpenTuiExtensionsDialogProps,
} from './dialogs-extensions.js';
import {
  OpenTuiMcpDialog,
  type McpServerAction,
  type McpServerInfo,
} from './dialogs-mcp.js';
import { OpenTuiPermissionsDialog } from './dialogs-permissions.js';
import { OpenTuiAuthDialog } from './dialogs-auth.js';
import { OpenTuiArenaDialog } from './dialogs-arena.js';
import { OpenTuiMemoryDialog } from './dialogs-memory-status.js';
import { OpenTuiStatusLineDialog } from './dialogs-statusline.js';
import {
  OpenTuiApprovalModeDialog,
  OpenTuiEffortDialog,
  OpenTuiOutputStyleDialog,
} from './dialogs-modes.js';
import {
  OpenTuiStatsDialog,
  OpenTuiSkillsDialog,
} from './dialogs-stats-skills.js';
import {
  OpenTuiDeleteDialog,
  OpenTuiDiffDialog,
  OpenTuiEditorDialog,
  OpenTuiResumeDialog,
  OpenTuiSubagentCreateDialog,
  OpenTuiSubagentListDialog,
  OpenTuiTrustDialog,
} from './dialogs-misc.js';
import { OpentuiRewindSelector, type RestoreOption } from './session-rewind.js';
import type { RewindTurn } from './session-rewind-model.js';
import { OpenTuiHooksDialog } from './dialogs-hooks.js';

export interface OpenTuiDialogMountProps {
  request: OpenTuiDialogRequest;
  extensionRefreshState?: ExtensionRefreshState;
  host: OpenTuiAppHost;
  config: Config;
  settings: LoadedSettings;
  /** Interactive command registry — drives the help overlay. （対話モードのコマンド一覧。ヘルプ画面の表示内容になる） */
  commands: readonly SlashCommand[];
  onClose: () => void;
  notify: (text: string) => void;
  /** Writes text into the composer (arena "fill input", slash re-inject). （入力欄へテキストを書き込む。arena の「入力欄へ流し込む」やスラッシュコマンドの再投入に使う） */
  fillInput?: (text: string) => void;
  /** Applies a setting chosen in the settings dialog (shell-owned). （設定ダイアログで選ばれた設定項目を適用する。シェル側が所有） */
  onSelectSetting?: (name: string, scope: SettingScope) => void;
  onRestartRequest?: () => void;
  /** Notifies the shell that the approval mode changed (spinner/prompt sync). （承認モードが変わったことをシェルに通知する。スピナーやプロンプト表示の同期用） */
  onApprovalModeChanged?: (mode: ApprovalMode) => void;
  statusLineState?: StatusLineState;
  rewindTurns?: readonly RewindTurn[];
  onRewind?: (turn: RewindTurn, option: RestoreOption) => Promise<void>;
  /** Row budget of the popup region, handed to every dialog leg — the legs
   * that window a body (model, theme, approval mode, settings, effort,
   * output style, the permission rule and directory lists, the hooks and
   * extension lists, the MCP tool and resource lists, the arena pickers, the
   * session picker's, the diff and subagent scrollboxes) size themselves
   * from it, and the rest ignore it — and to the help overlay's body rows.
   * Required so a caller cannot budget the overlay from the raw terminal
   * height — five rows more than the region holds — by forgetting it.
   * （ポップアップ領域の行数の予算。すべてのダイアログに渡される。本文をウィンドウ表示する
   * ダイアログ（モデル、テーマ、承認モード、設定、effort、出力スタイル、権限ルールと
   * ディレクトリの一覧、hooks と拡張機能の一覧、MCP のツールとリソースの一覧、arena の選択画面、
   * セッション選択画面、diff とサブエージェントのスクロール領域）はこれで自身の大きさを決め、
   * それ以外は無視する。ヘルプ画面の本文行数にも使われる。必須にしているのは、渡し忘れた
   * 呼び出し側が、端末の生の高さ（領域より 5 行多い）でヘルプ画面の予算を決めてしまうことを
   * 防ぐため。） */
  availableTerminalHeight: number;
}

// 【補足】OpenTuiDialogMount はダイアログ 1 つ分の表示を担う関数コンポーネント。
// 前半で全ダイアログ分のフック（useState / useEffect / useKeyboard 等）を無条件に宣言し、
// 後半の switch (request.dialog) で該当するダイアログの JSX を返す。
// フックを条件分岐の中で呼べないのは React の「フックの規則」による制約（呼び出し順で
// state を識別するため）。
export function OpenTuiDialogMount(props: OpenTuiDialogMountProps) {
  const { request, host, config, settings, commands, onClose, notify } = props;
  const isHelp = request.dialog === 'help';
  const dimensions = useTerminalDimensions();

  /**
   * ink writes these dialog outcomes to the transcript, and for the commands
   * whose result phase closes while the dialog is still open it records the
   * same row, so nothing else would replay on resume. The shell's notify slot
   * is transient and closes with the dialog. A null `rawCommand` is a command
   * ink keeps out of the recording (`SLASH_COMMANDS_SKIP_RECORDING`).
   *
   * 日本語
   * ink はこれらのダイアログの結果をトランスクリプトに書き込み、ダイアログがまだ開いている間に
   * 結果フェーズが閉じるコマンドについては同じ行を記録する。そうしないと再開（resume）時に
   * 再生されるものが何も無くなるからである。シェルの notify 欄は一時的なもので、ダイアログと
   * 一緒に閉じてしまう。`rawCommand` が null のものは、ink が記録対象から外しているコマンド
   * （`SLASH_COMMANDS_SKIP_RECORDING`）である。
   *
   * 【補足】処理: (1) INFO / ERROR の履歴アイテムを作って host.addItem で画面の履歴に追加、
   * (2) rawCommand があればチャット記録サービス（ChatRecordingService）にスラッシュコマンドの
   * 結果として保存し、セッション再開時に再現できるようにする。
   */
  const reportResult = (
    rawCommand: string | null,
    text: string,
    level: 'info' | 'error' = 'info',
    presentation?: HistoryItemInfo['presentation'],
  ) => {
    const item: HistoryItemInfo | HistoryItemError =
      level === 'error'
        ? { type: MessageType.ERROR, text }
        : {
            type: MessageType.INFO,
            text,
            ...(presentation ? { presentation } : {}),
          };
    host.addItem(item, Date.now());
    if (!rawCommand) return;
    config.getChatRecordingService?.()?.recordSlashCommand({
      phase: 'result',
      rawCommand,
      outputHistoryItems: [{ ...item }],
    });
  };

  // --- permission rules (rebuild after add/delete) ------------------------
  // --- 権限ルール（追加/削除の後に再構築する） ---
  // 【補足】useState に関数を渡すと初回描画時だけ実行される（遅延初期化）。
  // permissions ダイアログ以外では無駄な構築をしないよう null にしている。
  const [permissions, setPermissions] = useState(() =>
    request.dialog === 'permissions' ? buildPermissionsData(config) : null,
  );
  const reloadPermissions = () => setPermissions(buildPermissionsData(config));

  // --- mcp inventory (async OAuth enrich on open) -------------------------
  // --- MCP サーバー一覧（開いたときに OAuth 状態を非同期で補完する） ---
  // 【補足】まず同期的に組み立てた一覧を即表示し、その後 enrichMcpOAuthState の非同期結果で
  // 差し替える。`alive` フラグは、結果が届く前にダイアログが閉じた（アンマウント/依存変化）
  // 場合に古い結果で state を更新しないためのガード（AbortController を使わない簡易版の中断）。
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  useEffect(() => {
    if (request.dialog !== 'mcp') return;
    let alive = true;
    const initial = buildMcpServers(config);
    setMcpServers(initial);
    void enrichMcpOAuthState(config, initial).then((enriched) => {
      if (alive) setMcpServers(enriched);
    });
    return () => {
      alive = false;
    };
  }, [request.dialog, config]);

  // 【補足】MCP サーバーへの操作（再接続 / 承認 / 無効化の切替 / 認証 / 認証情報の消去など）を実行し、結果メッセージを
  // 通知する。状態が変わった場合は一覧を作り直し、OAuth 状態も改めて補完する。
  const runMcpAction = (server: McpServerInfo, action: McpServerAction) => {
    void applyMcpServerAction(config, settings, server, action).then(
      (result) => {
        if (result.message) notify(result.message);
        if (result.changed) {
          const next = buildMcpServers(config);
          setMcpServers(next);
          void enrichMcpOAuthState(config, next).then(setMcpServers);
        }
      },
    );
  };

  // --- extension management (rows / busy / status / discover filter) ------
  // --- 拡張機能の管理（行一覧 / 処理中フラグ / ステータス表示 / 検索フィルター） ---
  const [extRows, setExtRows] = useState<readonly ExtensionRow[]>(() =>
    request.dialog === 'extensions_manage' ? buildExtensionRows(config) : [],
  );
  const [extBusy, setExtBusy] = useState(false);
  const [extStatus, setExtStatus] = useState<ExtensionsStatusMessage | null>(
    null,
  );
  const [extDiscoverFilter, setExtDiscoverFilter] = useState<string | null>(
    null,
  );
  const reloadExtensions = useCallback(
    () => setExtRows(buildExtensionRows(config)),
    [config],
  );
  const reportExtension = (
    message: string,
    level: string,
    changed: boolean,
  ) => {
    setExtStatus({
      type: level as ExtensionsStatusMessage['type'],
      text: message,
    });
    if (changed) reloadExtensions();
  };

  // 【補足】拡張機能 1 件への操作を実行する。処理中は extBusy を true にし、完了時に settle で
  // 解除して結果を表示する。'update' と 'mark-update' だけは Promise を返し、ダイアログ側が
  // 更新結果の状態を受け取れるようにしている。default 節の `never` は網羅性チェック。
  const runExtensionAction = (
    name: string,
    action: ExtensionDetailAction | 'toggle',
    arg?: unknown,
  ) => {
    setExtBusy(true);
    const settle = (
      r: { message: string; changed: boolean; level: string } | void,
    ) => {
      setExtBusy(false);
      if (r) reportExtension(r.message, r.level, r.changed);
    };
    switch (action) {
      case 'toggle':
        void applyExtensionToggle(
          config,
          name,
          extRows.find((row) => row.key === name)?.enabled ?? false,
        ).then(settle);
        break;
      case 'favorite':
        settle(applyExtensionFavorite(config, name));
        break;
      case 'uninstall':
        void applyExtensionUninstall(config, name).then(settle);
        break;
      case 'change-scope':
        void applyExtensionScopeChange(
          config,
          name,
          arg as 'user' | 'project',
        ).then(settle);
        break;
      case 'update':
        return applyExtensionUpdate(config, name).then((result) => {
          settle(result);
          return result.changed ? ('up-to-date' as const) : undefined;
        });
      case 'mark-update':
        return applyExtensionUpdateCheck(config, name).then((result) => {
          setExtBusy(false);
          setExtStatus({
            type: result.state === 'error' ? 'error' : 'info',
            text: result.message,
          });
          return result.state;
        });
      default: {
        const exhaustive: never = action;
        void exhaustive;
      }
    }
    return undefined;
  };

  // --- model dialog error (kept open on failed selection) -----------------
  // --- モデル選択ダイアログのエラー（選択に失敗したらダイアログを開いたままにする） ---
  const [modelError, setModelError] = useState<string | null>(null);
  const subscriptionSignedIn = useSubscriptionSignedIn();
  // ink ModelDialog's three guards: `committed` keeps a successful pick from
  // also announcing the model that survived, and from starting a second switch,
  // while the latch plus in-flight flag keep a second Escape — or a second
  // Enter landing mid-apply — from doing either again. None resets: this mount
  // unmounts when the dialog closes.
  // ink の ModelDialog が持つ 3 つのガード: `committed` は、選択が成功した後に「元のモデルを
  // 維持した」旨まで通知してしまうことと、2 回目の切り替えを開始することを防ぐ。ラッチ（latch）
  // と実行中フラグは、2 回目の Escape や適用途中に届いた 2 回目の Enter がそのどちらかを再び
  // 起こすことを防ぐ。どれもリセットしない。ダイアログが閉じればこのマウント自体が
  // アンマウントされるからである。
  // 【補足】state ではなく ref を使うのは、値の変化で再描画させず、同じイベント処理の中で
  // 即座に最新値を読めるようにするため（二重押しの競合対策）。
  const modelSelectionCommittedRef = useRef(false);
  const modelCloseLatchRef = useRef(false);
  const modelSelectionInFlightRef = useRef(false);

  // --- help overlay interaction -------------------------------------------
  // --- ヘルプ画面の操作 ---
  const [helpTab, setHelpTabState] = useState<HelpTab>('general');
  // A held Tab hands the whole burst to the handler from the last render, so
  // the cycle must read where the previous key of the burst landed.
  // Tab キーを押しっぱなしにすると、連続入力がまとめて直前の描画時点のハンドラーに渡される。
  // そのため、タブの巡回は「連続入力のうち直前のキーがどこに着地したか」を読む必要がある。
  // 【補足】state は再描画されるまで更新されないため、ref にも同時に書き込んで最新値を保持する。
  const helpTabRef = useRef(helpTab);
  helpTabRef.current = helpTab;
  const setHelpTab = (next: HelpTab) => {
    helpTabRef.current = next;
    setHelpTabState(next);
  };
  const [helpScroll, setHelpScroll] = useState(0);
  const dialogWidth = dialogAreaWidth(dimensions.width);
  const helpBodyRows = computeHelpBodyRows(props.availableTerminalHeight);
  const helpWindowRows = helpCommandWindowRows(helpBodyRows);
  // Only the two command tabs have a scrollable window, and its bound is that
  // tab's line count. Clamping here rather than leaving it to the render keeps
  // a held ↓ from running the offset past the end, where ↑ would then appear
  // dead until it climbed back down to the last window that actually moved.
  // スクロール可能なウィンドウを持つのは 2 つのコマンド一覧タブだけで、その上限はそのタブの
  // 行数で決まる。描画側に任せずここで上限に収めることで、↓ の押しっぱなしでオフセットが末尾を
  // 越えてしまうのを防ぐ。越えてしまうと、実際に動いた最後のウィンドウ位置まで戻るまでの間、
  // ↑ が効いていないように見えてしまう。
  const helpMaxScroll = useMemo(() => {
    if (helpTab === 'general') return 0;
    const lines =
      helpTab === 'custom-commands'
        ? buildHelpCustomCommandLines(commands, dialogWidth)
        : buildHelpCommandsLines(commands, dialogWidth);
    return helpScrollMax(lines, helpWindowRows);
  }, [helpTab, commands, dialogWidth, helpWindowRows]);

  // 【補足】useKeyboard は OpenTUI のキー入力フック。ヘルプ画面のときだけ反応し、
  // Esc で閉じる / Tab・Shift+Tab でタブ巡回 / ↑↓・PageUp/PageDown でスクロールする。
  // toOriginalKey（./key-map.ts）で OpenTUI のキーイベントを ink 互換のキー名に変換している。
  // `!` の非 null アサーション（HELP_TABS[...]!）は「undefined ではない」とコンパイラに伝える。
  useKeyboard((key) => {
    if (!isHelp) return;
    const { name, shift } = toOriginalKey(key);
    if (name === 'escape') {
      onClose();
      return;
    }
    const tabCount = HELP_TABS.length;
    const activeIndex = HELP_TABS.findIndex(
      (entry) => entry.tab === helpTabRef.current,
    );
    if (name === 'tab') {
      const step = shift ? -1 : 1;
      setHelpTab(HELP_TABS[(activeIndex + step + tabCount) % tabCount]!.tab);
      setHelpScroll(0);
      return;
    }
    if (helpTab === 'general') return;
    if (name === 'down') {
      setHelpScroll((prev) => Math.min(helpMaxScroll, prev + 1));
    } else if (name === 'up') {
      setHelpScroll((prev) => Math.max(0, prev - 1));
    } else if (name === 'pagedown') {
      setHelpScroll((prev) => Math.min(helpMaxScroll, prev + helpWindowRows));
    } else if (name === 'pageup') {
      setHelpScroll((prev) => Math.max(0, prev - helpWindowRows));
    }
  });

  // --- per-request rendering ----------------------------------------------
  // --- 要求の種類ごとの描画 ---

  switch (request.dialog) {
    case 'help': {
      return (
        <HelpOverlay
          commands={commands}
          tab={helpTab}
          scroll={helpScroll}
          bodyRows={helpBodyRows}
          width={dialogWidth}
        />
      );
    }

    case 'theme':
      return (
        <OpenTuiThemeDialog
          settings={settings}
          availableTerminalHeight={props.availableTerminalHeight}
          onHighlight={() => {}}
          onSelect={(themeName, scope) => {
            const result = applyThemeSelection(settings, themeName, scope);
            if (result.error) notify(result.error);
            else if (result.applied) notify(`Theme set to ${result.applied}.`);
            onClose();
          }}
        />
      );

    case 'settings':
      return (
        <OpenTuiSettingsDialog
          settings={settings}
          config={config}
          onRestartRequest={props.onRestartRequest}
          availableTerminalHeight={props.availableTerminalHeight}
          onSelect={(name, scope) => {
            if (name === undefined) {
              onClose();
              return;
            }
            if (props.onSelectSetting) {
              // The owner routes sub-dialog settings by replacing the
              // request — closing here would clobber the dialog it opens.
              // 所有者（シェル）は、サブダイアログを開く設定項目を「要求の差し替え」で
              // 振り分ける。ここで閉じてしまうと、開こうとしたダイアログを潰してしまう。
              props.onSelectSetting(name, scope);
              return;
            }
            notify(`'${name}' opens a dialog this shell does not mount.`);
            onClose();
          }}
        />
      );

    case 'statusline':
      return (
        <OpenTuiStatusLineDialog
          settings={settings}
          config={config}
          state={props.statusLineState}
          addItem={host.addItem}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'memory':
      return (
        <OpenTuiMemoryDialog
          config={config}
          settings={settings}
          host={host}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'auth':
      return (
        <OpenTuiAuthDialog
          config={config}
          settings={settings}
          initialError={request.initialError}
          openedViaCommand={request.openedViaCommand}
          onClose={onClose}
          notify={(text, presentation) => {
            reportResult(
              request.openedViaCommand ? '/auth' : null,
              text,
              'info',
              presentation,
            );
          }}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'editor':
      return (
        <OpenTuiEditorDialog
          config={config}
          settings={settings}
          onClose={onClose}
          notify={(text) => reportResult('/editor', text)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'trust':
      return (
        <OpenTuiTrustDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'permissions': {
      const data = permissions ?? buildPermissionsData(config);
      return (
        <OpenTuiPermissionsDialog
          rules={data.rules}
          directories={data.directories}
          initialDirectories={data.initialDirectories}
          availableTerminalHeight={props.availableTerminalHeight}
          onAddRule={(ruleText, type, scope) => {
            addPermissionRule(config, settings, ruleText, type, scope);
            reloadPermissions();
          }}
          onDeleteRule={(raw, type) => {
            deletePermissionRule(config, settings, raw, type);
            reloadPermissions();
          }}
          onAddDirectory={(dir) => {
            addWorkspaceDirectory(config, settings, dir);
            reloadPermissions();
          }}
          onRemoveDirectory={(dir) => {
            removeWorkspaceDirectory(config, settings, dir);
            reloadPermissions();
          }}
          onExit={onClose}
        />
      );
    }

    case 'approval-mode':
      return (
        <OpenTuiApprovalModeDialog
          config={config}
          settings={settings}
          onClose={onClose}
          onApprovalModeChanged={(mode) => {
            props.onApprovalModeChanged?.(mode);
            onClose();
          }}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'effort':
      return (
        <OpenTuiEffortDialog
          config={config}
          settings={settings}
          onClose={onClose}
          notify={(text, level) => reportResult('/effort', text, level)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'output-style':
      return (
        <OpenTuiOutputStyleDialog
          config={config}
          settings={settings}
          onClose={onClose}
          notify={(text, level) => reportResult('/output-style', text, level)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'delete':
      return (
        <OpenTuiDeleteDialog
          config={config}
          logger={host.logger}
          settings={settings}
          onClose={onClose}
          notify={(text, level) => reportResult(null, text, level)}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'resume':
      return (
        <OpenTuiResumeDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
          matchedSessions={
            request.matchedSessions as SessionListItem[] | undefined
          }
          onSelect={(sessionId) => {
            void host.handleResume(sessionId).catch((error: unknown) => {
              // handleResumeSession reports the failures it handles as
              // transcript rows itself; this only catches a throw from outside
              // its try, where no row was written.
              // handleResumeSession は自身で処理した失敗をトランスクリプトの行として報告する。
              // ここで捕まえるのは、その try の外で投げられた（行が書かれていない）例外だけ。
              reportResult(
                null,
                error instanceof Error ? error.message : String(error),
                'error',
              );
            });
            onClose();
          }}
        />
      );

    case 'extensions_manage': {
      // 【補足】Partial<Record<K, V>> は「K の各キーを省略可能に持つ辞書」型。
      // ここでは installed タブの行だけを渡し、他タブ（discover 等）はカタログ側が読み込む。
      const rowsByTab: Partial<Record<ExtensionsTab, readonly ExtensionRow[]>> =
        { installed: extRows };
      return (
        <OpenTuiExtensionCatalogMount
          config={config}
          request={request}
          host={host}
          extensionRefreshState={props.extensionRefreshState}
          onCatalogStatus={setExtStatus}
          onCatalogChanged={reloadExtensions}
          onClose={onClose}
          status={extStatus}
          busy={extBusy}
          availableTerminalHeight={props.availableTerminalHeight}
          discoverFilter={extDiscoverFilter}
          onDiscoverFilterChange={setExtDiscoverFilter}
          rowsByTab={rowsByTab}
          onRowAction={(row, action) =>
            runExtensionAction(row.key, action as ExtensionDetailAction)
          }
          onDetailAction={(row, action, arg) =>
            runExtensionAction(row.key, action, arg)
          }
        />
      );
    }

    case 'hooks':
      return (
        <OpenTuiHooksDialog
          config={config}
          settings={settings}
          availableTerminalHeight={props.availableTerminalHeight}
          notice={
            config?.getHookSystem()
              ? [
                  t('Reopen this menu to reload hook definitions.'),
                  t(
                    'Hook controls and HTTP security settings require a restart.',
                  ),
                ].join('\n')
              : undefined
          }
          onClose={onClose}
        />
      );

    case 'mcp':
      return (
        <OpenTuiMcpDialog
          availableTerminalHeight={props.availableTerminalHeight}
          servers={mcpServers}
          getServerTools={(server) => getMcpServerTools(config, server.name)}
          getServerResources={(server) =>
            getMcpServerResources(config, server.name)
          }
          onClose={onClose}
          onServerAction={runMcpAction}
        />
      );

    case 'rewind':
      return (
        <OpentuiRewindSelector
          availableTerminalHeight={props.availableTerminalHeight}
          turns={props.rewindTurns ?? []}
          fileCheckpointingEnabled={config.getFileCheckpointingEnabled()}
          getDiffStats={(promptId) =>
            config.getFileHistoryService().getDiffStats(promptId)
          }
          onRewind={async (turn, option) => {
            await props.onRewind?.(turn, option);
          }}
          onCancel={onClose}
        />
      );

    case 'diff':
      return (
        <OpenTuiDiffDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'stats':
      return (
        <OpenTuiStatsDialog
          config={config}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'arena':
      return (
        <OpenTuiArenaDialog
          config={config}
          mode={request.mode}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
          notify={
            request.mode === 'select' || request.mode === 'stop'
              ? (text, level) =>
                  reportResult(`/arena ${request.mode}`, text, level)
              : notify
          }
          // Enter in the model picker starts an arena session by writing the
          // command into the composer, which the entry layer owns. Without that
          // owner the selection would vanish behind a closed dialog, so say so.
          // モデル選択画面で Enter を押すと、コマンドを入力欄へ書き込むことで arena セッションを
          // 開始する。入力欄はエントリー層が所有しているため、その所有者がいないと選択内容は
          // 閉じたダイアログの裏で消えてしまう。だからその旨を通知する。
          onFillInput={(text) => {
            if (props.fillInput) props.fillInput(text);
            else
              notify(
                'The composer is not wired, so the arena command is lost.',
              );
          }}
        />
      );

    case 'subagent_create':
      return (
        <OpenTuiSubagentCreateDialog
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'subagent_list':
      return (
        <OpenTuiSubagentListDialog
          config={config}
          settings={settings}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'skills_manage':
      return (
        <OpenTuiSkillsDialog
          config={config}
          onClose={onClose}
          availableTerminalHeight={props.availableTerminalHeight}
        />
      );

    case 'model': {
      // 【補足】request.mode は 'primary'（メインモデル）・'advisor'・fast モデル用など、選択対象の種類
      // （commands-registry.ts の routeDialogToOpenTui で決まる）。
      // 選択肢一覧と初期カーソル位置を組み立て、結果は /model または /advisor の実行結果として記録する。
      const entries = buildModelEntries(
        config,
        request.mode,
        subscriptionSignedIn,
      );
      const initialKey = computeModelDialogInitialKey({
        config,
        settings,
        entries,
        mode: request.mode,
      });
      const reportModel = (text: string) =>
        reportResult(request.mode === 'advisor' ? '/advisor' : '/model', text);
      return (
        <OpenTuiModelDialog
          entries={entries}
          mode={request.mode}
          persistScope={request.persistScope}
          initialKey={initialKey}
          errorMessage={modelError}
          availableTerminalHeight={props.availableTerminalHeight}
          onClose={() => {
            if (
              modelCloseLatchRef.current ||
              modelSelectionInFlightRef.current
            ) {
              return;
            }
            modelCloseLatchRef.current = true;
            // ink ModelDialog.closeWithoutSelection: escaping the primary
            // picker reports the model that survived. The auxiliary pickers
            // stay silent there too.
            // ink の ModelDialog.closeWithoutSelection と同じ: メインのモデル選択画面を Esc で
            // 抜けたときは、維持されたモデルを報告する。補助的な選択画面はそこでも何も言わない。
            if (
              request.mode === 'primary' &&
              !modelSelectionCommittedRef.current
            ) {
              reportModel(
                t('Kept model as {{model}}', {
                  model:
                    config.getActiveRuntimeModelSnapshot?.()?.modelId ||
                    config.getModel(),
                }),
              );
            }
            onClose();
          }}
          onSelect={(selectionKey) => {
            // ink ModelDialog.handleSelect: a pick already applying — or one
            // that landed — must not start another, or two switches race and
            // both report.
            // ink の ModelDialog.handleSelect と同じ: 適用中の選択や、既に確定した選択がある間は
            // 別の選択を開始してはならない。さもないと 2 つの切り替えが競合し、両方が結果を報告する。
            // 【補足】成功時はダイアログを閉じ、失敗時は modelError を設定して開いたままにする。
            // finally で必ず実行中フラグを下ろす（Java の try-finally と同じ考え方）。
            if (
              modelSelectionInFlightRef.current ||
              modelSelectionCommittedRef.current
            ) {
              return;
            }
            modelSelectionInFlightRef.current = true;
            void applyModelSelection({
              config,
              settings,
              entries,
              mode: request.mode,
              selectionKey,
              persistScope: request.persistScope,
            })
              .then((outcome) => {
                if (outcome.ok) {
                  modelSelectionCommittedRef.current = true;
                  modelCloseLatchRef.current = true;
                  setModelError(null);
                  if (outcome.message) reportModel(outcome.message);
                  onClose();
                } else {
                  setModelError(outcome.error);
                }
              })
              .finally(() => {
                modelSelectionInFlightRef.current = false;
              });
          }}
        />
      );
    }

    default: {
      const unhandled: never = request;
      throw new Error(
        `Unhandled OpenTUI dialog request: ${JSON.stringify(unhandled)}`,
      );
    }
  }
}

// 【補足】拡張機能ダイアログにカタログ（インストール/再読込の機能）を付けて表示するラッパー。
// 非同期のインストールや再読込が終わった時点で、まだ「同じダイアログ・同じ作業ディレクトリ・
// 同じセッション・同じ ExtensionManager」のままかを isCurrent() で確認し、途中で状態が
// 変わっていれば「インストールはキャンセルされた」として例外にする（古い操作の結果が新しい
// 状態に混入するのを防ぐ）。
//   - owner: 依存値の組。どれかが変わると新しいオブジェクトになる
//   - revision: owner が変わるたびに値を 1 増やし、OpenTuiExtensionsDialog の key に使って
//     ダイアログを作り直す（内部状態のリセット）
//   - reload: プラグインのランタイム再読込 → コマンド再読込 → 変更済みフラグのクリア。
//     失敗時は extensionRefreshState に失敗を記録して例外を再送出する
// `...dialogProps` は残余引数の分割代入で、明示的に取り出さなかった props をまとめて受け取る。
function OpenTuiExtensionCatalogMount({
  config,
  request,
  host,
  extensionRefreshState,
  onCatalogStatus,
  onCatalogChanged,
  ...dialogProps
}: OpenTuiExtensionsDialogProps & {
  config: Config;
  request: OpenTuiDialogRequest;
  host: OpenTuiAppHost;
  extensionRefreshState?: ExtensionRefreshState;
  onCatalogStatus: (status: ExtensionsStatusMessage | null) => void;
  onCatalogChanged: () => void;
}) {
  const cwd = config.getTargetDir();
  const session = config.getSessionId();
  const manager = config.getExtensionManager();
  const owner = useMemo(
    () => ({ request, config, cwd, session, manager }),
    [request, config, cwd, session, manager],
  );
  const latest = useRef(owner);
  latest.current = owner;
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrent = useCallback(
    () =>
      mounted.current &&
      latest.current === owner &&
      config.getTargetDir() === owner.cwd &&
      config.getSessionId() === owner.session &&
      config.getExtensionManager() === owner.manager,
    [owner, config],
  );
  const revision = useRef({ owner, value: 0 });
  if (revision.current.owner !== owner)
    revision.current = { owner, value: revision.current.value + 1 };
  const reload = useCallback(async () => {
    if (!isCurrent()) throw new Error(t('Extension installation cancelled.'));
    const revision = extensionRefreshState?.notifyExtensionsReloadStarted();
    try {
      await reloadPluginsRuntime({
        config,
        reloadCommands: async () => {
          if (!isCurrent())
            throw new Error(t('Extension installation cancelled.'));
          await host.reloadCommands();
        },
      });
      if (!isCurrent()) throw new Error(t('Extension installation cancelled.'));
      extensionRefreshState?.clearExtensionsChanged(revision);
    } catch (error) {
      extensionRefreshState?.markExtensionsReloadFailed(undefined, revision);
      throw error;
    }
  }, [config, host, extensionRefreshState, isCurrent]);
  return (
    <OpenTuiExtensionsDialog
      key={revision.current.value}
      {...dialogProps}
      catalog={{
        manager,
        cwd,
        isCurrent,
        reload,
        onStatus: onCatalogStatus,
        onChanged: onCatalogChanged,
      }}
    />
  );
}
