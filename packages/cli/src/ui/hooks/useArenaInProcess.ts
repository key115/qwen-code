/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview useArenaInProcess — bridges ArenaManager in-process events
 * to AgentViewContext agent registration.
 *
 * Subscribes to `config.onArenaManagerChange()` to react immediately when
 * the arena manager is set or cleared. Event listeners are attached to the
 * manager's emitter as soon as it appears — the backend is resolved lazily
 * inside the AGENT_START handler, which only fires after the backend is
 * initialized.
 *
 * 日本語
 * useArenaInProcess — ArenaManager のインプロセス（同一プロセス内実行）イベントを、
 * AgentViewContext へのエージェント登録に橋渡しする。
 *
 * `config.onArenaManagerChange()` を購読し、Arena マネージャーが設定・解除されたら即座に反応する。
 * マネージャーが現れたらすぐにそのイベントエミッターへリスナーを付ける — バックエンドは
 * AGENT_START ハンドラの中で遅延的に解決する（このイベントはバックエンドの初期化後にしか発火しない）。
 *
 * 【補足】このファイルの役割: /arena（複数モデルに同じ課題を並列で解かせて比較する機能）で起動された
 * 各エージェントを、画面上部のエージェントタブとして登録・解除する。呼び出し元:
 * packages/cli/src/ui/contexts/AgentViewContext.tsx の AgentViewProvider。
 * 同じ構造のチーム版が packages/cli/src/ui/hooks/useTeamInProcess.ts にある。
 */

import { useEffect, useRef } from 'react';
import type { ArenaManager } from '@qwen-code/qwen-code-core/agents/arena/ArenaManager.js';
import { ArenaEventType } from '@qwen-code/qwen-code-core/agents/arena/arena-events.js';
import type {
  ArenaAgentStartEvent,
  ArenaSessionCompleteEvent,
} from '@qwen-code/qwen-code-core/agents/arena/arena-events.js';
import { ArenaSessionStatus } from '@qwen-code/qwen-code-core/agents/arena/types.js';
import type { InProcessBackend } from '@qwen-code/qwen-code-core/agents/backends/InProcessBackend.js';
import { DISPLAY_MODE } from '@qwen-code/qwen-code-core/agents/backends/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { AgentViewActions } from '../contexts/AgentViewContext.js';
import { theme } from '../semantic-colors.js';

// 【補足】タブごとに順番に割り当てる表示色（テーマの意味色から選ぶ）。
const AGENT_COLORS = [
  theme.text.accent,
  theme.text.link,
  theme.status.success,
  theme.status.warning,
  theme.text.code,
  theme.status.error,
];

/**
 * Bridge arena in-process events to agent tab registration/unregistration.
 *
 * Called by AgentViewProvider — accepts config and actions directly so the
 * hook has no dependency on AgentViewContext (avoiding a circular import).
 *
 * 日本語
 * Arena のインプロセスイベントを、エージェントタブの登録／解除へ橋渡しする。
 *
 * AgentViewProvider から呼ばれる — config と actions を直接受け取ることで、このフックが
 * AgentViewContext に依存しない（循環 import を避ける）ようにしている。
 */
export function useArenaInProcess(
  config: Config | null,
  actions: AgentViewActions,
): void {
  // 【補足】actions は毎レンダーで変わり得るが、イベントハンドラからは常に最新を使いたいので ref 経由にする。
  // これで useEffect の依存を config だけにでき、購読の張り直しを避けられる。
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    if (!config) return;

    let detachArenaListeners: (() => void) | null = null;
    const retryTimeouts = new Set<ReturnType<typeof setTimeout>>();

    /** Remove agent tabs, cancel pending retries, and detach arena events. （エージェントタブを削除し、保留中の再試行を取り消し、Arena のイベント購読を外す） */
    const detachSession = () => {
      actionsRef.current.unregisterAll();
      for (const t of retryTimeouts) clearTimeout(t);
      retryTimeouts.clear();
      detachArenaListeners?.();
      detachArenaListeners = null;
    };

    /** Attach to an arena manager's event emitter. The backend is resolved
     *  lazily — we only need it when registering agents, not at subscribe
     *  time. This avoids the race where setArenaManager fires before
     *  manager.start() initializes the backend.
     *
     *  日本語
     *  Arena マネージャーのイベントエミッターに接続する。バックエンドは遅延的に解決する —
     *  必要なのはエージェント登録時であり、購読時ではない。これで setArenaManager が
     *  manager.start() によるバックエンド初期化より先に発火する競合を避けられる。 */
    const attachSession = (manager: ArenaManager) => {
      const emitter = manager.getEventEmitter();
      let colorIndex = 0;

      const nextColor = () => AGENT_COLORS[colorIndex++ % AGENT_COLORS.length]!;

      /** Resolve the InProcessBackend, or null if not applicable. （InProcessBackend を取得する。該当しなければ null） */
      // 【補足】Arena のバックエンドには表示モードの種類があり（例: tmux などの別プロセス表示）、
      // タブ表示に登録できるのは同一プロセス内でエージェントを動かす IN_PROCESS の場合だけ。
      const getInProcessBackend = (): InProcessBackend | null => {
        const backend = manager.getBackend();
        if (!backend || backend.type !== DISPLAY_MODE.IN_PROCESS) return null;
        return backend as InProcessBackend;
      };

      // Register agents that already started (events may have fired before
      // the callback was attached).
      // 既に開始済みのエージェントを登録する（コールバック接続前にイベントが発火済みの場合がある）。
      const inProcessBackend = getInProcessBackend();
      if (inProcessBackend) {
        for (const agentState of manager.getAgentStates()) {
          const interactive = inProcessBackend.getAgent(agentState.agentId);
          if (interactive) {
            actionsRef.current.registerAgent(
              agentState.agentId,
              interactive,
              agentState.model.modelId,
              nextColor(),
              agentState.model.displayName,
            );
          }
        }
      }

      // AGENT_START fires *before* backend.spawnAgent() creates the
      // AgentInteractive, so getAgent() may return undefined. Retry briefly.
      // AGENT_START は backend.spawnAgent() が AgentInteractive を作る「前」に発火するので、
      // getAgent() が undefined を返すことがある。短時間だけ再試行する。
      // 【補足】50ms 間隔で最大 20 回（約 1 秒）。タイマーは retryTimeouts に記録し、
      // セッション終了時（detachSession）にまとめて取り消す。
      const MAX_RETRIES = 20;
      const RETRY_MS = 50;

      const onAgentStart = (event: ArenaAgentStartEvent) => {
        const tryRegister = (retriesLeft: number) => {
          const backend = getInProcessBackend();
          if (!backend) return; // not an in-process session （インプロセスのセッションではない）

          const interactive = backend.getAgent(event.agentId);
          if (interactive) {
            actionsRef.current.registerAgent(
              event.agentId,
              interactive,
              event.model.modelId,
              nextColor(),
              event.model.displayName,
            );
            return;
          }
          if (retriesLeft > 0) {
            const timeout = setTimeout(() => {
              retryTimeouts.delete(timeout);
              tryRegister(retriesLeft - 1);
            }, RETRY_MS);
            retryTimeouts.add(timeout);
          }
        };
        tryRegister(MAX_RETRIES);
      };

      const onSessionComplete = (event: ArenaSessionCompleteEvent) => {
        // IDLE means agents finished but the session is still alive for
        // follow-up interaction — keep the tab bar.
        // IDLE はエージェントが作業を終えたがセッションは追加のやり取りのために生きている状態 —
        // タブバーは残す。
        if (event.result.status === ArenaSessionStatus.IDLE) return;
        detachSession();
      };

      const onSessionError = () => detachSession();

      emitter.on(ArenaEventType.AGENT_START, onAgentStart);
      emitter.on(ArenaEventType.SESSION_COMPLETE, onSessionComplete);
      emitter.on(ArenaEventType.SESSION_ERROR, onSessionError);

      detachArenaListeners = () => {
        emitter.off(ArenaEventType.AGENT_START, onAgentStart);
        emitter.off(ArenaEventType.SESSION_COMPLETE, onSessionComplete);
        emitter.off(ArenaEventType.SESSION_ERROR, onSessionError);
      };
    };

    // 【補足】マネージャーが差し替わったら、旧セッションを必ず片付けてから新しい方へ接続する。
    const handleManagerChange = (manager: ArenaManager | null) => {
      detachSession();
      if (manager) {
        attachSession(manager);
      }
    };

    // Subscribe to future changes.
    // 今後の変更を購読する。
    // 【補足】Config.onArenaManagerChange はコールバックを 1 つだけ保持する setter 方式
    // （packages/core/src/config/config.ts）。そのためクリーンアップでは null を渡して登録を外している。
    config.onArenaManagerChange(handleManagerChange);

    // Handle the case where a manager already exists when we mount.
    // マウント時点で既にマネージャーが存在する場合に対応する。
    const current = config.getArenaManager();
    if (current) {
      attachSession(current);
    }

    return () => {
      config.onArenaManagerChange(null);
      detachSession();
    };
  }, [config]);
}
