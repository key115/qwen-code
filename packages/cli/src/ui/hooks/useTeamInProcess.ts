/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview useTeamInProcess — bridges TeamManager in-process events
 * to AgentViewContext agent registration.
 *
 * Subscribes to `config.onTeamManagerChange()` to react immediately when
 * the team manager is set or cleared. When a teammate joins, the
 * InProcessBackend is queried for the AgentInteractive handle which is
 * then registered in AgentViewContext so it appears as a tab.
 *
 * Follows the useArenaInProcess pattern exactly.
 *
 * 日本語
 * useTeamInProcess — TeamManager のプロセス内（in-process）イベントを、AgentViewContext への
 * エージェント登録へ橋渡しする。
 *
 * `config.onTeamManagerChange()` を購読し、チームマネージャーが設定・解除されたら即座に反応する。
 * チームメイト（teammate）が参加すると、InProcessBackend から AgentInteractive のハンドルを取得し、
 * それを AgentViewContext に登録してタブとして表示させる。
 *
 * useArenaInProcess と全く同じパターンに従う。
 */

// 【補足】このファイルの役割: 「エージェントチーム」機能で、同じプロセス内で動くチームメイト
// （サブエージェント）を UI のタブとして表示するための橋渡しフック。
// 呼び出し元: ui/contexts/AgentViewContext.tsx の AgentViewProvider 内 useTeamInProcess(config ?? null, actions)。
// イベント発行元は core の agents/team/TeamManager.ts、エージェント実体は agents/backends/InProcessBackend.ts。
// 姉妹実装: ui/hooks/useArenaInProcess.ts（Arena 機能用の同種フック）。

import { useEffect, useRef } from 'react';
import type { InProcessBackend } from '@qwen-code/qwen-code-core/agents/backends/InProcessBackend.js';
import { DISPLAY_MODE } from '@qwen-code/qwen-code-core/agents/backends/types.js';
import type { TeamManager } from '@qwen-code/qwen-code-core/agents/team/TeamManager.js';
import { TeamEventType } from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import type {
  TeammateJoinedEvent,
  TeammateExitedEvent,
} from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { AgentViewActions } from '../contexts/AgentViewContext.js';
import { theme } from '../semantic-colors.js';

// 【補足】チームメイトのタブ色の候補。チームファイル等で色が指定されていなければ順番に割り当てる。
const TEAMMATE_COLORS = [
  theme.text.accent,
  theme.text.link,
  theme.status.success,
  theme.status.warning,
  theme.text.code,
  theme.status.error,
];

/**
 * Bridge team in-process events to agent tab registration/unregistration.
 *
 * Called by AgentViewProvider — accepts config and actions directly so the
 * hook has no dependency on AgentViewContext (avoiding a circular import).
 *
 * 日本語
 * チームのプロセス内イベントを、エージェントタブの登録/登録解除へ橋渡しする。
 *
 * AgentViewProvider から呼ばれる。config と actions を直接受け取ることで、このフックが
 * AgentViewContext に依存しないようにしている（循環 import を避けるため）。
 */
export function useTeamInProcess(
  config: Config | null,
  actions: AgentViewActions,
): void {
  // 【補足】actions を ref 経由で参照する定石。毎レンダーで最新の actions を ref に入れておくことで、
  // useEffect の依存に actions を含めずに済み（＝ actions が変わってもリスナーを張り直さない）、
  // かつコールバック内からは常に最新の関数を呼べる。
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    if (!config) return;

    let detachTeamListeners: (() => void) | null = null;
    const retryTimeouts = new Set<ReturnType<typeof setTimeout>>();
    // Track only the agent ids this hook has registered so
    // detaching the team session doesn't wipe agents owned by
    // other hooks (e.g. useArenaInProcess writes into the same
    // AgentViewContext map).
    // このフックが登録したエージェント ID だけを記録する。こうすることで、チームのセッションを
    // 切り離すときに他のフックが所有するエージェントまで消さずに済む
    // （例: useArenaInProcess も同じ AgentViewContext のマップに書き込む）。
    const ownedAgentIds = new Set<string>();

    /** Remove agent tabs, cancel pending retries, and detach team events. （エージェントタブを削除し、保留中の再試行を取り消し、チームイベントの購読を解除する。） */
    const detachSession = () => {
      for (const id of ownedAgentIds) {
        actionsRef.current.unregisterAgent(id);
      }
      ownedAgentIds.clear();
      for (const t of retryTimeouts) clearTimeout(t);
      retryTimeouts.clear();
      detachTeamListeners?.();
      detachTeamListeners = null;
    };

    /** Attach to a team manager's event emitter. The backend is resolved
     *  lazily — we only need it when registering agents, not at subscribe
     *  time.
     *
     *  日本語
     *  チームマネージャーのイベントエミッターに接続する。バックエンドは遅延解決する —
     *  必要なのはエージェント登録時であり、購読時点では不要なため。 */
    const attachSession = (manager: TeamManager) => {
      const emitter = manager.getEventEmitter();
      let colorIndex = 0;

      const nextColor = () =>
        TEAMMATE_COLORS[colorIndex++ % TEAMMATE_COLORS.length]!;

      /** Resolve the InProcessBackend, or null if not applicable. （InProcessBackend を取得する。該当しなければ null。） */
      // 【補足】表示モードが in-process 以外（DISPLAY_MODE の 'tmux' / 'iterm2' など、別ペインで動くバックエンド）ならタブ登録は不要。
      const getInProcessBackend = (): InProcessBackend | null => {
        const backend = manager.getBackend();
        if (!backend || backend.type !== DISPLAY_MODE.IN_PROCESS) {
          return null;
        }
        return backend as InProcessBackend;
      };

      // Register teammates that already joined (events may have fired
      // before the callback was attached).
      // すでに参加済みのチームメイトを登録する（コールバックを接続する前にイベントが発火済みの場合があるため）。
      const teamFile = manager.getTeamFile();
      const inProcessBackend = getInProcessBackend();
      if (inProcessBackend) {
        for (const member of teamFile.members) {
          const interactive = inProcessBackend.getAgent(member.agentId);
          if (interactive) {
            // Tab label is the teammate's name, not its model: teammates
            // usually inherit the leader's model, so a model label would be
            // empty (→ 'teammate') or identical across the whole team, making
            // tabs indistinguishable. The name is the teammate's identity.
            // タブのラベルはモデル名ではなくチームメイトの名前にする。チームメイトは通常リーダーの
            // モデルを引き継ぐので、モデル名だと空（→ 'teammate'）になるかチーム全員で同じになり、
            // タブを区別できなくなる。名前こそがチームメイトの識別子である。
            // 【補足】registerAgent の第 3 引数は modelId、第 5 引数は modelName（AgentViewContext.tsx の
            // AgentViewActions 参照）だが、どちらにも名前を渡している。
            actionsRef.current.registerAgent(
              member.agentId,
              interactive,
              member.name,
              member.color ?? nextColor(),
              member.name,
            );
            ownedAgentIds.add(member.agentId);
          }
        }
      }

      // TEAMMATE_JOINED fires after spawnAgent, but the backend
      // resolves lazily — retry briefly like useArenaInProcess.
      // TEAMMATE_JOINED は spawnAgent の後に発火するが、バックエンド側の解決は遅延するため、
      // useArenaInProcess と同様に短時間だけ再試行する。
      // 【補足】50ms × 最大 20 回 ≒ 最長 1 秒待つ。タイマーは retryTimeouts で管理し、切り離し時に全て取り消す。
      const MAX_RETRIES = 20;
      const RETRY_MS = 50;

      const onTeammateJoined = (event: TeammateJoinedEvent) => {
        const tryRegister = (retriesLeft: number) => {
          const backend = getInProcessBackend();
          if (!backend) return;

          const interactive = backend.getAgent(event.agentId);
          if (interactive) {
            // Label the tab by teammate name (see discovery path above).
            // タブのラベルはチームメイト名にする（上の既存メンバー登録の処理を参照）。
            actionsRef.current.registerAgent(
              event.agentId,
              interactive,
              event.name,
              event.color ?? nextColor(),
              event.name,
            );
            ownedAgentIds.add(event.agentId);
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

      const onTeammateExited = (event: TeammateExitedEvent) => {
        // Keep tabs visible after exit so the user can review output.
        // The tab status indicator will show completed/failed.
        // 終了後もタブは残し、ユーザーが出力を確認できるようにする。
        // タブの状態インジケーターが完了/失敗を表示する。
        // 【補足】`void event;` は未使用引数の lint 警告を避けるための記述。
        void event;
      };

      emitter.on(TeamEventType.TEAMMATE_JOINED, onTeammateJoined);
      emitter.on(TeamEventType.TEAMMATE_EXITED, onTeammateExited);

      detachTeamListeners = () => {
        emitter.off(TeamEventType.TEAMMATE_JOINED, onTeammateJoined);
        emitter.off(TeamEventType.TEAMMATE_EXITED, onTeammateExited);
      };
    };

    // 【補足】マネージャーが差し替わったら、旧マネージャー分のタブとリスナーを片付けてから新しい方に接続する。
    const handleManagerChange = (manager: TeamManager | null) => {
      detachSession();
      if (manager) {
        attachSession(manager);
      }
    };

    // Subscribe to future changes.
    // 今後の変更を購読する。
    config.onTeamManagerChange(handleManagerChange);

    // Handle the case where a manager already exists when we mount.
    // マウント時点ですでにマネージャーが存在する場合に対応する。
    const current = config.getTeamManager();
    if (current) {
      attachSession(current);
    }

    // 【補足】クリーンアップ: onTeamManagerChange(null, previous) は previous の購読解除を意味する
    // （core の config.ts の実装参照）。
    return () => {
      config.onTeamManagerChange(null, handleManagerChange);
      detachSession();
    };
  }, [config]);
}
