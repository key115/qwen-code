/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview AgentViewContext — React context for in-process agent view switching.
 *
 * Tracks which view is active (main or an agent tab) and the set of registered
 * AgentInteractive instances. Consumed by AgentTabBar, AgentChatView, and
 * DefaultAppLayout to implement tab-based agent navigation.
 *
 * Kept separate from UIStateContext to avoid bloating the main state with
 * in-process-only concerns and to make the feature self-contained.
 *
 * 日本語
 * AgentViewContext — 同一プロセス内（in-process）で動くエージェントのビュー切り替え用 React コンテキスト。
 *
 * どのビューがアクティブか（メイン、またはいずれかのエージェントタブ）と、登録済みの
 * AgentInteractive インスタンスの集合を管理する。AgentTabBar・AgentChatView・DefaultAppLayout が
 * これを使い、タブ形式のエージェント切り替えを実現する。
 *
 * in-process 専用の関心事でメインの状態を肥大化させないため、また機能を自己完結させるため、
 * UIStateContext とは分けている。
 *
 * 【補足】このファイルの役割（補足）:
 * - AgentViewProvider は ui/startInteractiveUI.tsx でアプリを包むように配置される。
 * - エージェントの登録/解除は、Arena（複数モデルを並行実行して比較する機能）とチーム（teammate）機能の
 *   イベントを橋渡しする hooks/useArenaInProcess.ts・hooks/useTeamInProcess.ts から行われる。
 * - 状態（AgentViewState）と操作（AgentViewActions）を別々の Context に分けているので、操作だけを使う
 *   コンポーネントは状態変化で再描画されない。
 * - 各エージェントへの追加メッセージのキュー（agentMessageQueues）と、その配送役 AgentQueueFlusher もここにある。
 */

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AgentStatus,
  type AgentInteractive,
  type ApprovalMode,
  type Config,
} from '@qwen-code/qwen-code-core';
import { useArenaInProcess } from '../hooks/useArenaInProcess.js';
import { useAgentStreamingState } from '../hooks/useAgentStreamingState.js';
import { useTeamInProcess } from '../hooks/useTeamInProcess.js';
import { StreamingState } from '../types.js';

// ─── Types ──────────────────────────────────────────────────
// ─── 型定義 ───

// 【補足】登録済みエージェント 1 件の情報。interactiveAgent は core 側の対話型エージェント本体。
export interface RegisteredAgent {
  interactiveAgent: AgentInteractive;
  /** Model identifier shown in tabs and paths (e.g. "glm-5"). （タブやパスに表示するモデル識別子） */
  modelId: string;
  /** Human-friendly model name (e.g. "GLM 5"). （人が読みやすいモデル名） */
  modelName?: string;
  color: string;
}

// 【補足】Context で共有する状態。Map は ReadonlyMap として公開し、利用側が直接書き換えないようにしている。
export interface AgentViewState {
  /** 'main' or an agentId （'main' またはエージェント ID） */
  activeView: string;
  /** Registered in-process agents keyed by agentId （agentId をキーとした登録済み in-process エージェント） */
  agents: ReadonlyMap<string, RegisteredAgent>;
  /** Whether any agent tab's embedded shell currently has input focus. （いずれかのエージェントタブ内の埋め込みシェルが入力フォーカスを持っているか） */
  agentShellFocused: boolean;
  /** Last synced text from the active agent tab's input buffer. （アクティブなエージェントタブの入力バッファから最後に同期したテキスト） */
  agentInputBufferText: string;
  /**
   * Layout key synced by the active AgentComposer whenever its footer's
   * height-relevant state changes (status row, queued messages, input text,
   * streaming state). Consumed by AppContainer's controls-height measure
   * effect so the agent footer is re-measured on growth; '' before any
   * agent composer has synced.
   *
   * 日本語
   * アクティブな AgentComposer が、フッターの高さに関わる状態（ステータス行、キュー済みメッセージ、
   * 入力テキスト、ストリーミング状態）が変わるたびに同期するレイアウトキー。AppContainer の
   * コントロール領域の高さ計測エフェクトがこれを使い、エージェントのフッターが伸びたときに再計測する。
   * どのエージェントコンポーザーもまだ同期していなければ ''。
   */
  agentComposerLayoutKey: string;
  /** Whether the tab bar has keyboard focus (vs the agent input). （キーボードフォーカスがエージェント入力ではなくタブバーにあるか） */
  agentTabBarFocused: boolean;
  /** Per-agent approval modes (keyed by agentId). （エージェントごとの承認モード。agentId がキー） */
  agentApprovalModes: ReadonlyMap<string, ApprovalMode>;
  /**
   * Queued follow-up messages per agent (keyed by agentId). Held here —
   * not in the composer — because the layout keys AgentComposer by the
   * active view, so switching teammate tabs unmounts the composer and any
   * component-local queue would be silently discarded (#10069). Delivery
   * also lives here (AgentQueueFlusher) so queues flush even while the
   * agent's tab is unfocused (#10148).
   *
   * 日本語
   * エージェントごとのキュー済み追加メッセージ（agentId がキー）。コンポーザーではなくここで保持するのは、
   * レイアウトが AgentComposer をアクティブビューで key 付けしているため、チームメイトのタブを切り替えると
   * コンポーザーがアンマウントされ、コンポーネント内のキューは黙って捨てられてしまうから（#10069）。
   * 配送処理（AgentQueueFlusher）もここにあるので、エージェントのタブが非フォーカスでもキューは送られる（#10148）。
   */
  agentMessageQueues: ReadonlyMap<string, readonly string[]>;
}

// 【補足】状態を変更する操作の集合。Java のインターフェースのメソッド宣言と同様の書き方。
export interface AgentViewActions {
  switchToAgent(agentId: string): void;
  switchToNext(): void;
  switchToPrevious(): void;
  registerAgent(
    agentId: string,
    interactiveAgent: AgentInteractive,
    modelId: string,
    color: string,
    modelName?: string,
  ): void;
  unregisterAgent(agentId: string): void;
  unregisterAll(): void;
  setAgentShellFocused(focused: boolean): void;
  setAgentInputBufferText(text: string): void;
  setAgentComposerLayoutKey(key: string): void;
  setAgentTabBarFocused(focused: boolean): void;
  setAgentApprovalMode(agentId: string, mode: ApprovalMode): void;
  /** Replace the queued follow-up messages for an agent (see state docs). （エージェントのキュー済み追加メッセージを置き換える。状態側の説明を参照） */
  setAgentMessageQueue(agentId: string, queue: readonly string[]): void;
  /** Append one follow-up message without relying on a render-time snapshot. （描画時点のスナップショットに頼らず、追加メッセージを 1 件末尾に足す） */
  appendToAgentMessageQueue(agentId: string, message: string): void;
}

// ─── Context ────────────────────────────────────────────────
// ─── コンテキスト ───（既定値 null。プロバイダー未配置の検出に使い、下のフックで DEFAULT_* に置き換える）

const AgentViewStateContext = createContext<AgentViewState | null>(null);
const AgentViewActionsContext = createContext<AgentViewActions | null>(null);

// ─── Defaults (used when no provider is mounted) ────────────
// ─── 既定値（プロバイダーがマウントされていないときに使う）───

const DEFAULT_STATE: AgentViewState = {
  activeView: 'main',
  agents: new Map(),
  agentShellFocused: false,
  agentInputBufferText: '',
  agentComposerLayoutKey: '',
  agentTabBarFocused: false,
  agentApprovalModes: new Map(),
  agentMessageQueues: new Map(),
};

const noop = () => {};

const DEFAULT_ACTIONS: AgentViewActions = {
  switchToAgent: noop,
  switchToNext: noop,
  switchToPrevious: noop,
  registerAgent: noop,
  unregisterAgent: noop,
  unregisterAll: noop,
  setAgentShellFocused: noop,
  setAgentInputBufferText: noop,
  setAgentComposerLayoutKey: noop,
  setAgentTabBarFocused: noop,
  setAgentApprovalMode: noop,
  setAgentMessageQueue: noop,
  appendToAgentMessageQueue: noop,
};

// ─── Hook: useAgentViewState ────────────────────────────────
// ─── フック: useAgentViewState（状態の取得）───

export function useAgentViewState(): AgentViewState {
  return useContext(AgentViewStateContext) ?? DEFAULT_STATE;
}

// ─── Hook: useAgentViewActions ──────────────────────────────
// ─── フック: useAgentViewActions（操作の取得）───

export function useAgentViewActions(): AgentViewActions {
  return useContext(AgentViewActionsContext) ?? DEFAULT_ACTIONS;
}

// ─── Queue delivery ─────────────────────────────────────────
// ─── キューの配送 ───

// Shared empty queue identity so agents without queued messages don't
// allocate on every render.
// キューが空のエージェントが描画のたびに配列を確保しないよう、共有の空キュー（同一参照）を使う。
// 【補足】同一参照なので useEffect の依存配列でも「変化なし」と判定され、無駄なエフェクト実行も避けられる。
const EMPTY_MESSAGE_QUEUE: readonly string[] = [];

/**
 * Always-mounted delivery for one registered agent's queued follow-ups.
 *
 * AgentViewProvider mounts one flusher per registered agentId. Delivery
 * cannot live in AgentComposer: the layout renders it keyed by the active
 * view, so switching teammate tabs unmounts the composer while the queues
 * persist — an agent that settles to idle (or a terminal status) while
 * unfocused would otherwise keep accepted-but-undelivered messages forever
 * (#10148).
 *
 * 日本語
 * 登録済みエージェント 1 件分のキュー済み追加メッセージを配送する、常にマウントされたコンポーネント。
 *
 * AgentViewProvider は登録済みの agentId ごとに 1 つの flusher をマウントする。配送を AgentComposer に置けないのは、
 * レイアウトがコンポーザーをアクティブビューで key 付けして描画するため、チームメイトのタブを切り替えると
 * キューは残ったままコンポーザーがアンマウントされるから。そうなると、非フォーカス中にアイドル
 * （または終了状態）になったエージェントが、受け付けたのに配送されないメッセージを永遠に抱え続けてしまう（#10148）。
 *
 * 【補足】配送の流れ: エージェントがアイドル（StreamingState.Idle）でキューが空でなければ、
 * キューの全メッセージを改行で連結して 1 件にまとめ、キューを空にしてから enqueueMessage() で送る。
 * 終了状態（COMPLETED / CANCELLED / FAILED）なら配送せずキューを破棄する。描画は何もしない（null を返す）。
 */
function AgentQueueFlusher({ agentId }: { agentId: string }) {
  const { agents, agentMessageQueues } = useAgentViewState();
  const { setAgentMessageQueue } = useAgentViewActions();
  const registered = agents.get(agentId);
  const interactiveAgent = registered?.interactiveAgent;
  const { status, streamingState } = useAgentStreamingState(interactiveAgent);
  const messageQueue = agentMessageQueues.get(agentId) ?? EMPTY_MESSAGE_QUEUE;

  // Dedupe by queue identity: effects run twice per commit under
  // StrictMode, and the clear below only lands on the next render — without
  // this the same queue would be delivered twice.
  // キューの参照（同一性）で重複を排除する: StrictMode ではコミットごとにエフェクトが 2 回実行され、
  // 下のキュークリアは次の描画まで反映されないので、これがないと同じキューが 2 回配送されてしまう。
  const flushedQueueRef = useRef<readonly string[] | null>(null);

  useEffect(() => {
    // FAILED is undeliverable in every flavor. At the FAILED settle the
    // backend's one-shot terminal watcher has already run
    // releaseAgentResources (monitor notification routing removed, owned
    // monitors cancelled) and fired the exit callback
    // (core InProcessBackend.ts), and ArenaManager sanctions only
    // COMPLETED → RUNNING revival — FAILED → RUNNING is discarded — so a
    // delivered follow-up would restart the run loop (core's intentionally
    // unguarded enqueueMessage) for an agent every record still counts as
    // dead: the revived round burns tokens outside ArenaManager's books,
    // monitor notifications have no route, and the second settle is never
    // re-released or re-reported (the watcher is one-shot). The fatal
    // flavor (core sets `error`, not `lastRoundError`) is worse: the chat
    // was never created, so the restarted loop's runOneRound
    // early-returns on `!this.chat`, silently consuming the message while
    // settleRoundStatus flips FAILED → IDLE, erasing the failure state
    // (core agent-interactive.ts). Team-managed teammates are likewise
    // torn down synchronously by TeamManager on any terminal status.
    //
    // 日本語
    // FAILED はどの種類（flavor）でも配送不能。FAILED に落ち着いた時点で、バックエンドの 1 回限りの終了監視が
    // すでに releaseAgentResources を実行し（モニター通知のルーティング削除、所有モニターのキャンセル）、
    // 終了コールバックも発火している（core の InProcessBackend.ts）。また ArenaManager が認める復活は
    // COMPLETED → RUNNING だけで、FAILED → RUNNING は破棄される。そのため追加メッセージを配送すると、
    // あらゆる記録上は死んでいるエージェントの実行ループを再始動させてしまう（core の enqueueMessage は意図的にガードしていない）:
    // 復活したラウンドは ArenaManager の管理外でトークンを消費し、モニター通知の経路もなく、
    // 2 回目の終了は再解放も再報告もされない（監視は 1 回限りのため）。致命的な種類
    // （core が `lastRoundError` ではなく `error` を設定する場合）はさらに悪い: チャット自体が作られていないので、
    // 再始動したループの runOneRound は `!this.chat` で早期 return し、メッセージを黙って消費する一方、
    // settleRoundStatus が FAILED → IDLE に切り替えて失敗状態を消してしまう（core の agent-interactive.ts）。
    // チーム管理下のチームメイトも同様に、終了状態になると TeamManager が同期的に破棄する。
    if (
      status === AgentStatus.COMPLETED ||
      status === AgentStatus.CANCELLED ||
      status === AgentStatus.FAILED
    ) {
      // These agents can never accept the queued messages (master abort
      // tripped / agent shut down / failed / torn down), so drop them —
      // otherwise the display shows undeliverable "queued" follow-ups
      // forever.
      // これらのエージェントはキュー済みメッセージを二度と受け付けられない（マスターの中断が発動した /
      // シャットダウンした / 失敗した / 破棄された）ので破棄する。そうしないと、配送不能な「キュー済み」の
      // 追加メッセージが永遠に表示され続ける。
      if (messageQueue.length > 0) {
        setAgentMessageQueue(agentId, []);
      }
      return;
    }
    // 【補足】アイドルかつキューありかつ状態が取得済み（status !== undefined、＝エージェント登録済み）のときだけ配送する。
    if (
      streamingState === StreamingState.Idle &&
      messageQueue.length > 0 &&
      status !== undefined
    ) {
      if (flushedQueueRef.current === messageQueue) return;
      flushedQueueRef.current = messageQueue;
      const combined = messageQueue.join('\n');
      setAgentMessageQueue(agentId, []);
      interactiveAgent?.enqueueMessage(combined);
    }
  }, [
    streamingState,
    messageQueue,
    interactiveAgent,
    status,
    agentId,
    setAgentMessageQueue,
  ]);

  return null;
}

// ─── Provider ───────────────────────────────────────────────
// ─── プロバイダー ───

interface AgentViewProviderProps {
  config?: Config;
  children: React.ReactNode;
}

// 【補足】状態を useState で保持し、操作関数を useCallback で安定化して Context に流すプロバイダー本体。
// config は Arena / チーム機能のイベント購読に使う（未指定なら購読しない）。
export function AgentViewProvider({
  config,
  children,
}: AgentViewProviderProps) {
  const [activeView, setActiveView] = useState<string>('main');
  const [agents, setAgents] = useState<Map<string, RegisteredAgent>>(
    () => new Map(),
  );
  const [agentShellFocused, setAgentShellFocused] = useState(false);
  const [agentInputBufferText, setAgentInputBufferText] = useState('');
  const [agentComposerLayoutKey, setAgentComposerLayoutKey] = useState('');
  const [agentTabBarFocused, setAgentTabBarFocused] = useState(false);
  const [agentApprovalModes, setAgentApprovalModes] = useState<
    Map<string, ApprovalMode>
  >(() => new Map());
  const [agentMessageQueues, setAgentMessageQueues] = useState<
    Map<string, readonly string[]>
  >(() => new Map());
  // Synchronous mirror of the registered agent ids. The `agents` state only
  // reflects register/unregister after commit, so a same-batch append cannot
  // consult it to learn that an agent is being unregistered right now; this
  // ref is updated at action-call time so appendToAgentMessageQueue drops
  // follow-ups for a departing agent instead of resurrecting its queue.
  // 登録済みエージェント ID の同期的な写し。`agents` 状態はコミット後にしか登録/解除を反映しないので、
  // 同じバッチ内の追加処理はそれを見ても「今まさに解除中」だと分からない。この ref は操作を呼んだ時点で
  // 更新されるため、appendToAgentMessageQueue は去りゆくエージェントへの追加メッセージを、
  // キューを復活させずに破棄できる。
  const registeredIdsRef = useRef<Set<string>>(new Set());

  // ── Navigation ──
  // ── ナビゲーション（タブ切り替え）──
  // 【補足】switchToNext / switchToPrevious は ['main', ...エージェント ID] を循環する（剰余演算で端から端へ回り込む）。

  const switchToAgent = useCallback(
    (agentId: string) => {
      if (agents.has(agentId)) {
        setAgentShellFocused(false);
        setActiveView(agentId);
      }
    },
    [agents],
  );

  const switchToNext = useCallback(() => {
    const ids = ['main', ...agents.keys()];
    const currentIndex = ids.indexOf(activeView);
    const nextIndex = (currentIndex + 1) % ids.length;
    setAgentShellFocused(false);
    setActiveView(ids[nextIndex]!);
  }, [agents, activeView]);

  const switchToPrevious = useCallback(() => {
    const ids = ['main', ...agents.keys()];
    const currentIndex = ids.indexOf(activeView);
    const prevIndex = (currentIndex - 1 + ids.length) % ids.length;
    setAgentShellFocused(false);
    setActiveView(ids[prevIndex]!);
  }, [agents, activeView]);

  // Belt and braces for the switch resets above: the embedded-shell focus
  // belongs to the active tab's content, so ANY view change — including
  // unregisterAgent/unregisterAll bouncing activeView back to 'main'
  // without going through a switch — must drop a flag the unmounted
  // content can no longer clear (#9290 review). Skip the mount run: the
  // flag starts false there, and resetting it in the mount commit would
  // clobber a same-commit seed from the active tab's content.
  // 上の切り替え時リセットに対する念押し（二重の安全策）: 埋め込みシェルのフォーカスはアクティブタブの内容に属するので、
  // switch を経由せず unregisterAgent / unregisterAll で activeView が 'main' に戻る場合も含め、
  // あらゆるビュー変更で、アンマウントされた内容がもはやクリアできないフラグを下ろす必要がある（#9290 のレビュー）。
  // マウント時の実行はスキップする: そこではフラグは false で始まり、マウントのコミットでリセットすると、
  // アクティブタブの内容が同じコミット内で設定した初期値を上書きしてしまうため。
  const initialViewRef = useRef(true);
  useEffect(() => {
    if (initialViewRef.current) {
      initialViewRef.current = false;
      return;
    }
    setAgentShellFocused(false);
  }, [activeView]);

  // ── Registration ──
  // ── 登録 / 解除 ──
  // 【補足】setX((prev) => ...) は関数形式の state 更新。前の値から新しい Map を作って返す
  // （同じ Map を書き換えると React が変更を検知できないため、必ず new Map(prev) でコピーする）。

  const registerAgent = useCallback(
    (
      agentId: string,
      interactiveAgent: AgentInteractive,
      modelId: string,
      color: string,
      modelName?: string,
    ) => {
      registeredIdsRef.current.add(agentId);
      setAgents((prev) => {
        const next = new Map(prev);
        next.set(agentId, {
          interactiveAgent,
          modelId,
          color,
          modelName,
        });
        return next;
      });
      // Seed approval mode from the agent's own config
      // 承認モードの初期値をエージェント自身の設定から取得する
      const mode = interactiveAgent.getCore().runtimeContext.getApprovalMode();
      setAgentApprovalModes((prev) => {
        const next = new Map(prev);
        next.set(agentId, mode);
        return next;
      });
    },
    [],
  );

  // 【補足】解除時は関連する状態（承認モード・キュー）も削除し、解除したエージェントを表示中なら 'main' に戻す。
  // 該当エントリがなければ prev をそのまま返し、無駄な再描画を避ける。
  const unregisterAgent = useCallback((agentId: string) => {
    registeredIdsRef.current.delete(agentId);
    setAgents((prev) => {
      if (!prev.has(agentId)) return prev;
      const next = new Map(prev);
      next.delete(agentId);
      return next;
    });
    setAgentApprovalModes((prev) => {
      if (!prev.has(agentId)) return prev;
      const next = new Map(prev);
      next.delete(agentId);
      return next;
    });
    setAgentMessageQueues((prev) => {
      if (!prev.has(agentId)) return prev;
      const next = new Map(prev);
      next.delete(agentId);
      return next;
    });
    setActiveView((current) => (current === agentId ? 'main' : current));
  }, []);

  const unregisterAll = useCallback(() => {
    registeredIdsRef.current.clear();
    setAgents(new Map());
    setAgentApprovalModes(new Map());
    setAgentMessageQueues(new Map());
    setActiveView('main');
    setAgentTabBarFocused(false);
  }, []);

  const setAgentApprovalMode = useCallback(
    (agentId: string, mode: ApprovalMode) => {
      // Update the agent's runtime config so tool scheduling picks it up
      // ツールのスケジューリングに反映されるよう、エージェントの実行時設定を更新する
      const agent = agents.get(agentId);
      if (agent) {
        agent.interactiveAgent.getCore().runtimeContext.setApprovalMode(mode);
      }
      // Update UI state
      // UI 側の状態を更新する
      setAgentApprovalModes((prev) => {
        const next = new Map(prev);
        next.set(agentId, mode);
        return next;
      });
    },
    [agents],
  );

  const setAgentMessageQueue = useCallback(
    (agentId: string, queue: readonly string[]) => {
      setAgentMessageQueues((prev) => {
        const next = new Map(prev);
        if (queue.length === 0) {
          next.delete(agentId);
        } else {
          next.set(agentId, queue);
        }
        return next;
      });
    },
    [],
  );

  const appendToAgentMessageQueue = useCallback(
    (agentId: string, message: string) => {
      // Membership is checked against the registered-agents mirror, not the
      // queues map: empty queues hold no map entry (a `prev.has` guard would
      // drop the first message), and the mirror already reflects an
      // unregisterAgent that ran earlier in the same React batch.
      // 登録有無の確認はキューの Map ではなく登録済みエージェントの写しに対して行う: 空のキューは
      // Map にエントリを持たない（`prev.has` で判定すると最初のメッセージが捨てられる）し、写しは同じ React バッチ内で
      // 先に実行された unregisterAgent をすでに反映しているため。
      if (!registeredIdsRef.current.has(agentId)) return;
      setAgentMessageQueues((prev) => {
        const next = new Map(prev);
        next.set(agentId, [...(next.get(agentId) ?? []), message]);
        return next;
      });
    },
    [],
  );

  // ── Memoized values ──
  // ── メモ化した値（依存値が変わったときだけ新しいオブジェクトを作り、不要な再描画を防ぐ）──

  const state: AgentViewState = useMemo(
    () => ({
      activeView,
      agents,
      agentShellFocused,
      agentInputBufferText,
      agentComposerLayoutKey,
      agentTabBarFocused,
      agentApprovalModes,
      agentMessageQueues,
    }),
    [
      activeView,
      agents,
      agentShellFocused,
      agentInputBufferText,
      agentComposerLayoutKey,
      agentTabBarFocused,
      agentApprovalModes,
      agentMessageQueues,
    ],
  );

  const actions: AgentViewActions = useMemo(
    () => ({
      switchToAgent,
      switchToNext,
      switchToPrevious,
      registerAgent,
      unregisterAgent,
      unregisterAll,
      setAgentShellFocused,
      setAgentInputBufferText,
      setAgentComposerLayoutKey,
      setAgentTabBarFocused,
      setAgentApprovalMode,
      setAgentMessageQueue,
      appendToAgentMessageQueue,
    }),
    [
      switchToAgent,
      switchToNext,
      switchToPrevious,
      registerAgent,
      unregisterAgent,
      unregisterAll,
      setAgentShellFocused,
      setAgentInputBufferText,
      setAgentComposerLayoutKey,
      setAgentTabBarFocused,
      setAgentApprovalMode,
      setAgentMessageQueue,
      appendToAgentMessageQueue,
    ],
  );

  // ── In-process bridges ──
  // Bridge arena and team manager events to agent registration. The hooks
  // are kept in their own files for separation of concerns; they're called
  // here so the provider is the single owner of agent tab lifecycle.
  // ── in-process ブリッジ ──
  // Arena とチームマネージャーのイベントをエージェント登録に橋渡しする。関心の分離のためフックは別ファイルに置いているが、
  // プロバイダーがエージェントタブのライフサイクルの唯一の所有者になるよう、ここで呼び出している。
  useArenaInProcess(config ?? null, actions);
  useTeamInProcess(config ?? null, actions);

  // 【補足】下の JSX コメントの訳: 常にマウントされるキュー配送。登録済みエージェントごとに 1 つの flusher を置く。
  // 配送が key 付きコンポーザーのマウント有無に依存してはならない（#10148）。
  return (
    <AgentViewStateContext.Provider value={state}>
      <AgentViewActionsContext.Provider value={actions}>
        {/* Always-mounted queue delivery, one flusher per registered agent
            — delivery must not depend on the keyed composer being mounted
            (#10148). */}
        {[...agents.keys()].map((agentId) => (
          <AgentQueueFlusher key={agentId} agentId={agentId} />
        ))}
        {children}
      </AgentViewActionsContext.Provider>
    </AgentViewStateContext.Provider>
  );
}
