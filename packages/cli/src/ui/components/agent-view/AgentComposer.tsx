/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview AgentComposer — footer area for in-process agent tabs.
 *
 * Replaces the main Composer when an agent tab is active so that:
 *  - The loading indicator reflects the agent's status (not the main agent)
 *  - The input prompt sends messages to the agent (via enqueueMessage)
 *  - Keyboard events are scoped — no conflict with the main InputPrompt
 *
 * Wraps its content in a local StreamingContext.Provider so reusable
 * components like LoadingIndicator and RespondingSpinner read the
 * agent's derived streaming state instead of the main agent's.
 *
 * 日本語
 * AgentComposer — プロセス内（in-process）エージェントタブ用のフッター領域。
 *
 * エージェントタブがアクティブなときにメインの Composer の代わりに表示され、次を実現する:
 *  - ローディング表示がメインエージェントではなく、そのエージェントの状態を反映する
 *  - 入力プロンプトがメッセージをそのエージェントへ送る（enqueueMessage 経由）
 *  - キーボードイベントのスコープを限定し、メインの InputPrompt と競合しない
 *
 * 中身をローカルな StreamingContext.Provider で包むことで、LoadingIndicator や
 * RespondingSpinner のような再利用コンポーネントが、メインエージェントではなく
 * このエージェントから導出したストリーミング状態を読むようにしている。
 */

// 【補足】このファイルの役割:
// - packages/cli/src/ui/layouts/DefaultAppLayout.tsx で `<AgentComposer key={activeView} agentId={activeView} />`
//   として描画される（key が activeView なので、タブを切り替えるたびに再マウントされる）。
// - 主な部品: LoadingIndicator（実行中表示）、終了ステータス行、QueuedMessageDisplay（送信待ちキュー）、
//   BaseTextInput（入力欄）、AgentFooter（承認モードとコンテキスト使用率）。
// - 状態の多くは AgentViewContext（packages/cli/src/ui/contexts/AgentViewContext.tsx）に置かれ、
//   承認モード・メッセージキュー・タブバーのフォーカス等をタブ間で共有する。
// - エクスポートしている getAgentComposerLayoutKey / getAgentContextWindowSize は単体テストからも使われる。

import { Box, Text, useStdin } from 'ink';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import {
  ApprovalMode,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { AgentCore } from '@qwen-code/qwen-code-core/agents/runtime/agent-core.js';
import { tokenLimit } from '@qwen-code/qwen-code-core/core/tokenLimits.js';
import { runOutsideAgentContext } from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import {
  useAgentViewState,
  useAgentViewActions,
} from '../../contexts/AgentViewContext.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { StreamingContext } from '../../contexts/StreamingContext.js';
import { StreamingState } from '../../types.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useAgentStreamingState } from '../../hooks/useAgentStreamingState.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { useTextBuffer } from '../shared/text-buffer.js';
import { calculatePromptWidths } from '../../utils/layoutUtils.js';
import { BaseTextInput } from '../BaseTextInput.js';
import { LoadingIndicator } from '../LoadingIndicator.js';
import { QueuedMessageDisplay } from '../QueuedMessageDisplay.js';
import { AgentFooter } from './AgentFooter.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { theme } from '../../semantic-colors.js';
import { usePreferredEditor } from '../../hooks/usePreferredEditor.js';
import { t } from '../../../i18n/index.js';
import { getApprovalModePromptStyle } from '../approvalModeVisuals.js';

// ─── Types ──────────────────────────────────────────────────
// （型定義）

interface AgentComposerProps {
  agentId: string;
}

// ─── Layout key ─────────────────────────────────────────────
// （レイアウトキー）

/**
 * Build the layout key AppContainer's controls-height measure effect depends
 * on to re-measure the agent footer. The footer's height shifts with the
 * agent's streaming state (LoadingIndicator row), terminal status row
 * (Completed/Failed/Cancelled), queued-message display, and input text
 * wrapping — none of which AppContainer can observe through its own state.
 * Syncing this key to AgentViewContext is what triggers the re-measure;
 * mirrors getLiveAgentPanelLayoutKey for the LiveAgentPanel.
 *
 * 日本語
 * AppContainer の「操作領域の高さ計測」effect が依存するレイアウトキーを組み立て、
 * エージェントフッターを再計測させる。フッターの高さは、エージェントのストリーミング状態
 * （LoadingIndicator の行）、終了ステータス行（Completed/Failed/Cancelled）、キュー済み
 * メッセージの表示、入力テキストの折り返しによって変わるが、AppContainer は自身の状態から
 * これらを観測できない。このキーを AgentViewContext に同期することで再計測が起動する。
 * LiveAgentPanel 用の getLiveAgentPanelLayoutKey と同じ考え方。
 * 【補足】各要素を `|` で連結した文字列にすぎず、どれかが変われば文字列が変わる＝effect の依存値が
 * 変わる、という仕組み。利用先: packages/cli/src/ui/AppContainer.tsx（agentViewState.agentComposerLayoutKey）。
 */
export function getAgentComposerLayoutKey(parts: {
  streamingState: StreamingState;
  statusLabel: string;
  queuedMessageCount: number;
  inputText: string;
}): string {
  return [
    parts.streamingState,
    parts.statusLabel,
    parts.queuedMessageCount,
    parts.inputText,
  ].join('|');
}

/**
 * The context window the agent tab's usage line is sized against. An agent
 * on the session's model shares the session's window. An agent on its own
 * model gets that model's window: the one its registry entry declares, else
 * the model's known limit. Its runtime config is no guide here, because a
 * same-provider agent inherits the session's window when the registry
 * declares none, and a cross-provider agent has no window at all.
 *
 * 日本語
 * エージェントタブの使用率表示の基準とするコンテキストウィンドウ（context window）サイズを返す。
 * セッションと同じモデルを使うエージェントは、セッションのウィンドウを共有する。
 * 独自のモデルを使うエージェントは、そのモデルのウィンドウを使う（レジストリのエントリが
 * 宣言する値、なければそのモデルの既知の上限）。ここではエージェントのランタイム設定は
 * 当てにならない。同一プロバイダーのエージェントはレジストリに宣言がないとセッションの
 * ウィンドウを継承し、別プロバイダーのエージェントにはウィンドウが一切ないためである。
 * 【補足】判定の流れ:
 *   1. エージェントのモデル未指定 → セッションの contextWindowSize
 *   2. 同じモデル ID かつ同じ経路（authType と baseUrl が一致）→ セッションの contextWindowSize
 *   3. それ以外 → モデル設定（modelsConfig）で宣言値を探し、無ければ tokenLimit() の既知上限
 * `Pick<Config, ...>` は型から必要なメンバーだけを抜き出すユーティリティ型で、テストで
 * 小さなスタブを渡しやすくしている。
 */
export function getAgentContextWindowSize(
  config: Pick<
    Config,
    'getContentGeneratorConfig' | 'getModel' | 'getModelsConfig'
  >,
  core: Pick<AgentCore, 'modelConfig' | 'runtimeView'> | undefined,
): number | undefined {
  // The footer can render from inside the agent's own runtime frame, where
  // these getters answer with the agent's config, so read them outside it.
  // （フッターはエージェント自身のランタイムフレーム内から描画されることがあり、その場合
  // これらのゲッターはエージェントの設定を返すため、フレームの外で読む。）
  // 【補足】runOutsideAgentContext() は AsyncLocalStorage の exit() でエージェント文脈を一時的に
  // 外して関数を実行する（packages/core/src/agents/runtime/agent-context.ts）。
  const sessionConfig = runOutsideAgentContext(() =>
    config.getContentGeneratorConfig(),
  );
  const agentModel = core?.modelConfig.model;
  if (!agentModel) {
    return sessionConfig?.contextWindowSize;
  }
  const sessionModel = runOutsideAgentContext(() => config.getModel());
  const ownRoute = core?.runtimeView?.contentGeneratorConfig;
  // The same model id on another provider or endpoint is a different model,
  // so the session window only applies when the agent also shares its route.
  // （同じモデル ID でも別のプロバイダーやエンドポイントなら別モデルなので、セッションの
  // ウィンドウはエージェントが経路も共有している場合にのみ適用する。）
  const onSessionRoute =
    !ownRoute ||
    (ownRoute.authType === sessionConfig?.authType &&
      ownRoute.baseUrl === sessionConfig?.baseUrl);
  if (agentModel === sessionModel && onSessionRoute) {
    return sessionConfig?.contextWindowSize;
  }
  const route = ownRoute ?? sessionConfig;
  const modelsConfig = config.getModelsConfig();
  // Look up the entry for the route's own endpoint, then the one declared
  // without a base URL. `null` stops either lookup from taking an entry
  // declared for some other endpoint.
  // （まずその経路のエンドポイント用エントリを探し、次にベース URL なしで宣言されたエントリを探す。
  // `null` を渡すことで、どちらの検索でも別エンドポイント向けに宣言されたエントリを拾わないようにする。）
  const declared = route?.authType
    ? (
        modelsConfig.getResolvedModel(
          route.authType,
          agentModel,
          route.baseUrl ?? null,
        ) ?? modelsConfig.getResolvedModel(route.authType, agentModel, null)
      )?.generationConfig.contextWindowSize
    : undefined;
  // A declared window of 0 would divide the usage by zero.
  // （宣言値が 0 だと使用率の計算でゼロ除算になるため、正の値のときだけ採用する。）
  return declared !== undefined && declared > 0
    ? declared
    : tokenLimit(agentModel, 'input');
}

// ─── Component ──────────────────────────────────────────────
// （コンポーネント本体）

// Shared empty queue identity so unregistered agents don't allocate on
// every render.
// （共有の空キュー。未登録のエージェントで描画ごとに新しい配列を確保しないようにする。
// 参照が毎回同じなので、依存配列やメモ化も無駄に無効化されない。）
const EMPTY_MESSAGE_QUEUE: readonly string[] = [];

export const AgentComposer: React.FC<AgentComposerProps> = ({ agentId }) => {
  const {
    agents,
    agentTabBarFocused,
    agentShellFocused,
    agentApprovalModes,
    agentMessageQueues,
  } = useAgentViewState();
  const {
    setAgentInputBufferText,
    setAgentComposerLayoutKey,
    setAgentTabBarFocused,
    setAgentApprovalMode,
    appendToAgentMessageQueue,
  } = useAgentViewActions();
  const agent = agents.get(agentId);
  const interactiveAgent = agent?.interactiveAgent;

  const config = useConfig();
  const preferredEditor = usePreferredEditor();
  const { columns: terminalWidth } = useTerminalSize();
  const { inputWidth } = calculatePromptWidths(terminalWidth);
  const { stdin, setRawMode } = useStdin();

  const {
    status,
    streamingState,
    isInputActive,
    elapsedTime,
    lastPromptTokenCount,
  } = useAgentStreamingState(interactiveAgent);
  // 【補足】useAgentStreamingState（packages/cli/src/ui/hooks/useAgentStreamingState.ts）は
  // エージェントのステータスから StreamingState（Idle/Responding/WaitingForConfirmation）や
  // 入力可能かどうか（isInputActive）、経過時間、直近のプロンプトトークン数を導出する。

  // An open right-click context menu owns the keyboard while it is up
  // (mounted on this tab by AgentChatContent's ContentMouseController).
  // KeypressContext broadcasts to every subscriber and discards return
  // values, so the menu cannot consume a key for us — each consumer has to go
  // quiet itself, exactly as InputPrompt does for the main view.
  //
  // 日本語
  // 右クリックのコンテキストメニューが開いている間はメニューがキーボードを所有する
  // （このタブでは AgentChatContent の ContentMouseController がマウントする）。
  // KeypressContext は全購読者に配信し戻り値を捨てるため、メニューがキーを消費してくれる
  // ことはない。メイン画面の InputPrompt と同様に、各利用者が自分で黙る必要がある。
  // 【補足】inputDismissedMenuRef は「入力欄のキーで閉じたメニュー」を覚えておくための参照。
  // closeMenu() の反映（再描画）前に届く後続キーを、閉じたメニュー宛てとして飲み込まないようにする。
  const { menu: contextMenu, closeMenu } = useContextMenu();
  const inputDismissedMenuRef = useRef<typeof contextMenu>(null);

  // ── Escape to cancel the active agent round ──
  // （Escape キーで実行中のエージェントのラウンドを中止する。応答中・シェル非操作中・
  // メニュー非表示のときだけ有効。）

  useKeypress(
    (key) => {
      if (
        key.name === 'escape' &&
        streamingState === StreamingState.Responding
      ) {
        interactiveAgent?.cancelCurrentRound();
      }
    },
    {
      isActive:
        streamingState === StreamingState.Responding &&
        !agentShellFocused &&
        contextMenu === null,
    },
  );

  // ── Shift+Tab to cycle this agent's approval mode ──
  // （Shift+Tab でこのエージェントの承認モードを順に切り替える）
  // 【補足】承認モード（ApprovalMode）はツール実行前にユーザー確認を求めるかどうかの方針
  // （default / auto-edit / yolo など）。エージェントごとに AgentViewContext で保持し、
  // 未設定なら DEFAULT。Windows では Shift+Tab を検出できない端末があるため、Tab 単体も受け付ける。

  const agentApprovalMode =
    agentApprovalModes.get(agentId) ?? ApprovalMode.DEFAULT;

  useKeypress(
    (key) => {
      const isShiftTab = key.shift && key.name === 'tab' && !key.ctrl;
      const isWindowsTab =
        process.platform === 'win32' &&
        key.name === 'tab' &&
        !key.ctrl &&
        !key.meta;
      if (isShiftTab || isWindowsTab) {
        const currentIndex = APPROVAL_MODES.indexOf(agentApprovalMode);
        const nextIndex =
          currentIndex === -1 ? 0 : (currentIndex + 1) % APPROVAL_MODES.length;
        setAgentApprovalMode(agentId, APPROVAL_MODES[nextIndex]!);
      }
    },
    // Same broadcast rule as the Escape subscriber above: an open right-click
    // menu cannot consume a key for us, so this subscriber has to go quiet
    // itself. This one writes straight through to the agent runtime's
    // tool-scheduling policy, so a Shift+Tab aimed at the menu would silently
    // change the approval mode of the very teammate being decided about.
    // （上の Escape 購読者と同じ配信ルール: 開いている右クリックメニューはキーを消費できない
    // ので、この購読者は自分で黙る必要がある。この処理はエージェントランタイムのツール実行方針に
    // 直接書き込むため、メニュー宛ての Shift+Tab が、まさに判断対象のチームメイトの承認モードを
    // 気付かないうちに変えてしまう恐れがある。）
    { isActive: !agentShellFocused && contextMenu === null },
  );

  // ── Input buffer (independent from main agent) ──
  // （入力バッファ。メインエージェントの入力欄とは独立している）
  // 【補足】useTextBuffer は複数行テキスト編集の状態（テキスト・カーソル・折り返し済みの表示行）を
  // 管理するフック。isValidPath を常に false にしているので、ドラッグ＆ドロップされたパスの
  // 特別扱い（@path 形式への変換）は行わない。

  const isValidPath = useCallback((): boolean => false, []);

  const buffer = useTextBuffer({
    initialText: '',
    viewport: { height: 3, width: inputWidth },
    stdin,
    setRawMode,
    isValidPath,
    preferredEditor,
  });

  // Sync the active agent buffer text to context.
  // （アクティブなエージェントの入力テキストをコンテキストへ同期する）
  useEffect(() => {
    setAgentInputBufferText(buffer.text);
  }, [buffer.text, setAgentInputBufferText]);

  // When agent input is not active (agent running, completed, etc.),
  // auto-focus the tab bar so arrow keys switch tabs directly.
  // We also depend on streamingState so that transitions like
  // WaitingForConfirmation → Responding re-trigger the effect — the
  // approval keypress releases tab-bar focus (printable char handler),
  // but isInputActive stays false throughout, so without this extra
  // dependency the focus would never be restored.
  //
  // 日本語
  // エージェントの入力が無効なとき（エージェント実行中・完了済みなど）は、矢印キーで直接タブを
  // 切り替えられるようにタブバーへ自動フォーカスする。依存に streamingState も入れているのは、
  // WaitingForConfirmation → Responding のような遷移でも effect を再実行させるため。承認の
  // キー入力はタブバーのフォーカスを解除する（印字可能文字のハンドラー）が、isInputActive は
  // その間ずっと false のままなので、この追加の依存が無いとフォーカスが二度と戻らない。
  // 【注意: 実装との差異】useAgentStreamingState の isInputActive は Idle だけでなく Responding
  // （実行中）でも true になる。実際に false になるのは確認待ち（WaitingForConfirmation）や
  // 終了状態（完了・失敗・中止）のとき。
  useEffect(() => {
    if (!isInputActive) {
      setAgentTabBarFocused(true);
    }
  }, [isInputActive, streamingState, setAgentTabBarFocused]);

  // ── Focus management between input and tab bar ──
  // （入力欄とタブバーの間のフォーカス管理）
  // 【補足】BaseTextInput の onKeypress に渡すフック。戻り値 true は「このキーは処理済み
  // （入力欄に渡さない）」、false は「通常どおり入力欄で処理する」を意味する。

  const handleKeypress = useCallback(
    (key: Key): boolean => {
      // While the right-click context menu is open it owns the navigation
      // keys (the overlay handles them); any other key closes the menu and is
      // then processed normally, mirroring click-away dismissal. The
      // dismissing key must fall through rather than be swallowed, since
      // BaseTextInput still owns every non-navigation key.
      //
      // 日本語
      // 右クリックメニューが開いている間は、ナビゲーションキーはメニューのもの（オーバーレイが
      // 処理する）。それ以外のキーはメニューを閉じたうえで通常どおり処理する（メニュー外クリックで
      // 閉じる挙動と同じ）。閉じるきっかけになったキーは飲み込まずに素通しする必要がある。
      // ナビゲーション以外のキーはすべて BaseTextInput が担当するため。
      if (
        contextMenu !== null &&
        inputDismissedMenuRef.current !== contextMenu
      ) {
        if (
          key.name === 'up' ||
          key.name === 'down' ||
          key.name === 'return' ||
          key.name === 'escape'
        ) {
          return true;
        }
        // Only input dismissal releases subsequent keys before a render.
        // Menu activation must not also submit the draft on that same Enter.
        // （再描画前に後続キーを解放するのは、入力によってメニューを閉じた場合だけ。
        // メニュー項目の決定に使った Enter で、同時に下書きまで送信してはならない。）
        inputDismissedMenuRef.current = contextMenu;
        closeMenu();
      }

      // When tab bar has focus, block all non-printable keys so they don't
      // act on the hidden buffer. Printable characters fall through to
      // BaseTextInput naturally; the tab bar handler releases focus on the
      // same event so the keystroke appears in the input immediately.
      //
      // 日本語
      // タブバーにフォーカスがある間は、印字不可能なキーをすべてブロックし、見えていない
      // バッファに作用しないようにする。印字可能な文字は自然に BaseTextInput へ流れ、タブバー側の
      // ハンドラーが同じイベントでフォーカスを解放するので、打った文字がすぐ入力欄に現れる。
      if (agentTabBarFocused) {
        if (
          key.sequence &&
          key.sequence.length === 1 &&
          !key.ctrl &&
          !key.meta
        ) {
          return false; // let BaseTextInput type the character （BaseTextInput に文字を入力させる）
        }
        return true; // consume non-printable keys （印字不可能なキーは消費する）
      }

      // Down arrow at the bottom edge (or empty buffer) → focus the tab bar
      // （最下行で、または空バッファで下矢印 → タブバーへフォーカスを移す）
      if (keyMatchers[Command.NAVIGATION_DOWN](key)) {
        if (
          buffer.text === '' ||
          buffer.allVisualLines.length === 1 ||
          buffer.visualCursor[0] === buffer.allVisualLines.length - 1
        ) {
          setAgentTabBarFocused(true);
          return true;
        }
      }
      return false;
    },
    [buffer, agentTabBarFocused, setAgentTabBarFocused, contextMenu, closeMenu],
  );

  // ── Message queue display ──
  //
  // Queued follow-ups live in AgentViewContext (keyed by agentId) and are
  // delivered by the provider's always-mounted per-agent flusher, not here:
  // the layout keys this component by the active view, so a flush effect in
  // this component would only run while the agent's tab is focused (#10069,
  // #10148).
  //
  // 日本語
  // ── メッセージキューの表示 ──
  // キューに積まれた追加メッセージは AgentViewContext 内（agentId ごと）にあり、配送はここではなく
  // プロバイダー側で常時マウントされているエージェント単位の flusher（AgentQueueFlusher）が行う。
  // レイアウトはこのコンポーネントをアクティブなビューでキー付けしているため、ここに配送用の
  // effect を置くと、そのエージェントのタブが表示されている間しか動かないからである（#10069, #10148）。
  // 【補足】handleSubmit: エージェントが待機中（Idle）なら enqueueMessage() で即座に渡し、
  // 実行中などそれ以外の状態ならキューに積んで後で配送させる。空文字やエージェント不在なら何もしない。

  const messageQueue = agentMessageQueues.get(agentId) ?? EMPTY_MESSAGE_QUEUE;

  const handleSubmit = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || !interactiveAgent) return;
      if (streamingState === StreamingState.Idle) {
        interactiveAgent.enqueueMessage(trimmed);
      } else {
        appendToAgentMessageQueue(agentId, trimmed);
      }
    },
    [interactiveAgent, streamingState, agentId, appendToAgentMessageQueue],
  );

  // ── Render ──
  // （描画）
  // 【補足】statusLabel は終了ステータス行の文言と色。完了・失敗・中止以外（実行中など）では null で、
  // 行自体を出さない。t() は i18n（多言語化）の翻訳関数。

  const statusLabel = useMemo(() => {
    switch (status) {
      case AgentStatus.COMPLETED:
        return { text: t('Completed'), color: theme.status.success };
      case AgentStatus.FAILED:
        return {
          text: t('Failed: {{error}}', {
            error:
              interactiveAgent?.getError() ??
              interactiveAgent?.getLastRoundError() ??
              'unknown',
          }),
          color: theme.status.error,
        };
      case AgentStatus.CANCELLED:
        return { text: t('Cancelled'), color: theme.text.secondary };
      default:
        return null;
    }
  }, [status, interactiveAgent]);

  // Sync a layout key that changes whenever this footer's height can change
  // (loading row toggling, status row appearing, queued messages growing,
  // input wrapping). AppContainer's controls-height measure effect depends on
  // it via AgentViewContext; without the sync, controlsHeight stays
  // stale-high after the footer grows and the transcript viewport pushes the
  // composer and tab bar past the terminal bottom (#9507).
  //
  // 日本語
  // このフッターの高さが変わり得るたびに（ローディング行の表示切替、ステータス行の出現、
  // キュー済みメッセージの増加、入力の折り返し）変化するレイアウトキーを同期する。AppContainer の
  // 操作領域の高さ計測 effect は AgentViewContext 経由でこれに依存している。同期しないと、
  // フッターが伸びた後も controlsHeight が古い（高い）値のままになり、会話履歴のビューポートが
  // 入力欄とタブバーを端末の下端より外へ押し出してしまう（#9507）。
  const composerLayoutKey = getAgentComposerLayoutKey({
    streamingState,
    statusLabel: statusLabel?.text ?? '',
    queuedMessageCount: messageQueue.length,
    inputText: buffer.text,
  });
  useEffect(() => {
    setAgentComposerLayoutKey(composerLayoutKey);
  }, [composerLayoutKey, setAgentComposerLayoutKey]);

  // ── Approval-mode styling (mirrors main InputPrompt) ──
  // （承認モードに応じた見た目。メインの InputPrompt と同じ）
  // 【補足】プロンプト記号（"> " か "* "）と色を承認モードから決める（../approvalModeVisuals.ts）。
  // 入力不可またはタブバーにフォーカスがある間は枠線を既定色にして、入力欄が非アクティブだと示す。

  const approvalModePromptStyle = getApprovalModePromptStyle(agentApprovalMode);
  const statusColor = approvalModePromptStyle.color;

  const inputBorderColor =
    !isInputActive || agentTabBarFocused
      ? theme.border.default
      : (statusColor ?? theme.border.focused);

  const prefixNode = (
    <Text color={statusColor ?? theme.text.accent}>
      {approvalModePromptStyle.prefix}{' '}
    </Text>
  );
  const prefixWidth = 2; // "> " or "* " = 2 chars （"> " または "* " で 2 文字）

  // 【補足】描画の構成（上から順に）。下の JSX コメントの訳も兼ねる:
  // - StreamingContext.Provider: 子コンポーネントが useStreamingContext() で読む値を、
  //   メインエージェントではなくこのエージェントの streamingState に差し替える。
  // - 「Loading indicator…」: ローディング表示。メインの Composer と同じだが、差し替えた
  //   StreamingContext 経由でエージェントのストリーミング状態を読む。
  // - 「Terminal status…」: 完了・失敗したエージェントの終了ステータス表示。
  // - QueuedMessageDisplay: 送信待ちキューの表示。
  // - 「Input prompt…」: 入力プロンプト。メインの Composer と同様に常に表示する。
  // - 「Footer…」: フッター（承認モード＋コンテキスト使用率）。

  return (
    <StreamingContext.Provider value={streamingState}>
      <Box flexDirection="column" marginTop={1}>
        {/* Loading indicator — mirrors main Composer but reads agent's
            streaming state via the overridden StreamingContext. */}
        <LoadingIndicator
          currentLoadingPhrase={
            streamingState === StreamingState.Responding
              ? t('Thinking…')
              : undefined
          }
          elapsedTime={elapsedTime}
        />

        {/* Terminal status for completed/failed agents */}
        {statusLabel && (
          <Box marginLeft={2}>
            <Text color={statusLabel.color}>{statusLabel.text}</Text>
          </Box>
        )}

        <QueuedMessageDisplay messageQueue={messageQueue} showHint={false} />

        {/* Input prompt — always visible, like the main Composer */}
        <BaseTextInput
          buffer={buffer}
          onSubmit={handleSubmit}
          onKeypress={handleKeypress}
          showCursor={isInputActive && !agentTabBarFocused}
          placeholder={'  ' + t('Send a message to this agent')}
          prefix={prefixNode}
          prefixWidth={prefixWidth}
          borderColor={inputBorderColor}
          isActive={isInputActive && !agentShellFocused}
        />

        {/* Footer: approval mode + context usage */}
        <AgentFooter
          approvalMode={agentApprovalMode}
          promptTokenCount={lastPromptTokenCount}
          contextWindowSize={getAgentContextWindowSize(
            config,
            interactiveAgent?.getCore(),
          )}
          terminalWidth={terminalWidth}
        />
      </Box>
    </StreamingContext.Provider>
  );
};
