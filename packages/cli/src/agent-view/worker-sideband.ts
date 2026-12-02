/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View のワーカー（supervisor が起動した qwen セッション）側から
// supervisor へ状態を報告し、指示を受け取る「サイドバンド（端末出力とは別の制御用通信路）」のクライアント。
// - supervisor 側はワーカー起動時に createAgentViewWorkerSidebandEnv() で環境変数（セッション ID・
//   ソケットのエンドポイント・ワーカー用トークン・作業ディレクトリ）を渡す
//   （呼び出し元: ./supervisor-dispatch.ts、./supervisor-process.ts）。
// - ワーカー側はその環境変数を読み、workerEvent（ready/heartbeat/state 等の通知）と
//   workerControl（prompt/answer/stop/redraw 等の指示の取得＝ポーリング）を送る。
// - サーバー側の受け口と認可は ./supervisor-server.ts（authorizeSideband）。
// 【補足】基準コミット時点では、ワーカー側の関数（readAgentViewWorkerControlEvents、
// reportAgentViewWorkerState、startAgentViewWorkerHeartbeat など）をテスト以外から呼ぶ箇所は見当たらない（git grep で確認）。
import { callAgentViewSupervisor } from './supervisor-client.js';
import type {
  AgentViewInputKind,
  AgentViewWorkerControlEvent,
  AgentViewSessionState,
  AgentViewWorkerEvent,
} from './protocol.js';

// 【補足】supervisor → ワーカーへ情報を渡す環境変数名。WORKER='1' がワーカーとして起動された印。
// TOKEN はセッションごとの秘密値で、サイドバンド要求の認可に使われる。
export const QWEN_AGENT_VIEW_WORKER = 'QWEN_AGENT_VIEW_WORKER';
export const QWEN_AGENT_VIEW_SESSION_ID = 'QWEN_AGENT_VIEW_SESSION_ID';
export const QWEN_AGENT_VIEW_SIDEBAND = 'QWEN_AGENT_VIEW_SIDEBAND';
export const QWEN_AGENT_VIEW_TOKEN = 'QWEN_AGENT_VIEW_TOKEN';
export const QWEN_AGENT_VIEW_ACTIVE_CWD = 'QWEN_AGENT_VIEW_ACTIVE_CWD';

export const AGENT_VIEW_WORKER_ENV_KEYS = [
  QWEN_AGENT_VIEW_WORKER,
  QWEN_AGENT_VIEW_SESSION_ID,
  QWEN_AGENT_VIEW_SIDEBAND,
  QWEN_AGENT_VIEW_TOKEN,
  QWEN_AGENT_VIEW_ACTIVE_CWD,
] as const;

// 【補足】`as const` 配列の要素型を取り出して文字列リテラルのユニオン型にする定型句
// （'QWEN_AGENT_VIEW_WORKER' | 'QWEN_AGENT_VIEW_SESSION_ID' | ...）。Java の enum に近い使い方。
export type AgentViewWorkerEnvKey = (typeof AGENT_VIEW_WORKER_ENV_KEYS)[number];

export interface AgentViewWorkerSidebandEnv {
  sessionId: string;
  sidebandEndpoint: string;
  token: string;
  activeCwd: string;
}

// 【補足】ワーカーイベントのユニオン型から type ごとに 1 種類を取り出し（Extract）、
// sessionId を除いた（Omit）型を並べ直したもの。sessionId は送信時に環境変数から自動で付けるので、
// 呼び出し側には渡させない。
type AgentViewWorkerEventWithoutSession =
  | Omit<Extract<AgentViewWorkerEvent, { type: 'ready' }>, 'sessionId'>
  | Omit<Extract<AgentViewWorkerEvent, { type: 'heartbeat' }>, 'sessionId'>
  | Omit<Extract<AgentViewWorkerEvent, { type: 'detach' }>, 'sessionId'>
  | Omit<Extract<AgentViewWorkerEvent, { type: 'state' }>, 'sessionId'>;

export interface AgentViewWorkerStateReport {
  sessionState: AgentViewSessionState;
  cwd?: string;
  summary?: string;
  waitingFor?: string;
  inputKind?: AgentViewInputKind;
  lastResult?: string;
}

export interface AgentViewWorkerHeartbeat {
  dispose(): void;
}

// 【補足】モジュールスコープの状態（セッション ID をキーにした Map）。プロセス内で共有される。
// - lastStateReportKeys: 最後に送信成功した state イベントの JSON。同じ内容の重複送信を省く。
// - stateReportChains: セッションごとの送信 Promise チェーン。state 報告を必ず順番に送るための直列化。
// - pendingStateReports: プロンプト処理中の報告で、まだ届いたと確認できていないもの（再送用）。
// - activePrompts: supervisor から受け取ったプロンプトの進行段階
//   （received: 受信 → ready: ワーカーが idle を報告 → accepted: その後 working を報告＝処理開始）。
const lastStateReportKeys = new Map<string, string>();
const stateReportChains = new Map<string, Promise<void>>();
const pendingStateReports = new Map<string, AgentViewWorkerStateReport>();
const activePrompts = new Map<
  string,
  { promptId: string; phase: 'received' | 'ready' | 'accepted' }
>();

// 【補足】supervisor 側で、ワーカー子プロセスに渡す環境変数のセットを組み立てる。
export function createAgentViewWorkerSidebandEnv(
  config: AgentViewWorkerSidebandEnv,
): Record<AgentViewWorkerEnvKey, string> {
  return {
    [QWEN_AGENT_VIEW_WORKER]: '1',
    [QWEN_AGENT_VIEW_SESSION_ID]: config.sessionId,
    [QWEN_AGENT_VIEW_SIDEBAND]: config.sidebandEndpoint,
    [QWEN_AGENT_VIEW_TOKEN]: config.token,
    [QWEN_AGENT_VIEW_ACTIVE_CWD]: config.activeCwd,
  };
}

export function isAgentViewWorkerEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[QWEN_AGENT_VIEW_WORKER] === '1';
}

// 【補足】ワーカー側で環境変数を読み取る。ワーカーでない、または必要な値が 1 つでも欠けていれば undefined
// （＝サイドバンド通信は行わない）。以降の関数はすべてこれを起点に、通常の qwen 実行時は何もしない。
export function readAgentViewWorkerSidebandEnv(
  env: NodeJS.ProcessEnv = process.env,
): AgentViewWorkerSidebandEnv | undefined {
  if (!isAgentViewWorkerEnv(env)) {
    return undefined;
  }

  const sessionId = env[QWEN_AGENT_VIEW_SESSION_ID];
  const sidebandEndpoint = env[QWEN_AGENT_VIEW_SIDEBAND];
  const token = env[QWEN_AGENT_VIEW_TOKEN];
  const activeCwd = env[QWEN_AGENT_VIEW_ACTIVE_CWD];

  if (!sessionId || !sidebandEndpoint || !token || !activeCwd) {
    return undefined;
  }

  return {
    sessionId,
    sidebandEndpoint,
    token,
    activeCwd,
  };
}

// 【補足】ワーカーイベント（workerEvent）を supervisor に送る。sessionId とワーカートークンを付与し、
// supervisor 側の authorizeSideband がこのトークンで認可する。
export async function sendAgentViewWorkerEvent(
  event: AgentViewWorkerEventWithoutSession,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  const sideband = readAgentViewWorkerSidebandEnv(env);
  if (!sideband) return undefined;
  return callAgentViewSupervisor(sideband.sidebandEndpoint, 'workerEvent', {
    ...event,
    // Stamp at emit time so the dequeue ordering guard (event.at vs
    // lastQueuedPromptAt) protects in production — worker events are
    // otherwise built without an `at` field.
    //
    // 日本語
    // イベントを発行する時点で時刻を付ける。これにより、キューから外す順序を
    // event.at と lastQueuedPromptAt で確認する処理が本番でも働く。
    // そのままでは、ワーカーイベントに `at` フィールドが付かない。
    at: new Date().toISOString(),
    sessionId: sideband.sessionId,
    token: sideband.token,
  });
}

// 【補足】supervisor に溜まっている制御イベント（prompt/answer/stop/redraw）を取りに行く（ポーリング）。手順:
// 1. 未確認の state 報告があれば先に再送する（プロンプトの受理状況を supervisor に確実に伝えるため）。
// 2. workerControl を 1 秒タイムアウトで呼ぶ。
// 3. 応答を型ガードで検証し、不正な要素は捨てる。
// 4. 同じ promptId のプロンプトが再配信されても重複実行しないよう、処理中のものは除外する。
//    新しいプロンプトは activePrompts に 'received' として登録する。
export async function readAgentViewWorkerControlEvents(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgentViewWorkerControlEvent[]> {
  const sideband = readAgentViewWorkerSidebandEnv(env);
  if (!sideband) return [];
  const pendingReport = pendingStateReports.get(sideband.sessionId);
  if (pendingReport) {
    await reportAgentViewWorkerState(pendingReport, env);
  }

  const result = await callAgentViewSupervisor(
    sideband.sidebandEndpoint,
    'workerControl',
    {
      sessionId: sideband.sessionId,
      token: sideband.token,
    },
    { timeoutMs: 1000 },
  );

  if (!isRecord(result)) return [];
  const events = result['events'];
  if (!Array.isArray(events)) return [];
  return events.filter(isAgentViewWorkerControlEvent).filter((event) => {
    if (event.type !== 'prompt') return true;
    const active = activePrompts.get(sideband.sessionId);
    if (active?.promptId === event.promptId) return false;
    activePrompts.set(sideband.sessionId, {
      promptId: event.promptId,
      phase: 'received',
    });
    return true;
  });
}

// 【補足】ワーカーの状態（idle/working/completed 等）を state イベントとして報告する。
// 1. プロンプトの段階を進める: received で idle 報告 → ready、ready で working 報告 → accepted。
//    accepted（または今回 accepted になった）なら報告に promptId を付け、supervisor が
//    「どのプロンプトの処理結果か」を対応付けられるようにする。promptId 付きの報告は未確認（pending）として保持する。
// 2. 送信は stateReportChains でセッションごとに直列化し、前の送信が失敗しても次を続ける。
// 3. 直前に送れた内容と同じなら送らない。送信成功で pending を消し、終端状態（idle/completed/stopped/failed）なら
//    プロンプトの追跡を終える。送信失敗時は lastStateReportKeys を消し、次回同じ内容でも再送させる。
// 4. finally で、自分が最後のチェーンなら Map から外す（Map が肥大化しないように）。
export async function reportAgentViewWorkerState(
  report: AgentViewWorkerStateReport,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const sideband = readAgentViewWorkerSidebandEnv(env);
  if (!sideband) return;
  const activePrompt = activePrompts.get(sideband.sessionId);
  if (
    activePrompt &&
    activePrompt.phase === 'received' &&
    report.sessionState === 'idle'
  ) {
    activePrompt.phase = 'ready';
  }
  const promptId =
    activePrompt &&
    (activePrompt.phase === 'accepted' ||
      (activePrompt.phase === 'ready' && report.sessionState === 'working'))
      ? activePrompt.promptId
      : undefined;
  if (promptId && activePrompt?.phase === 'ready') {
    activePrompt.phase = 'accepted';
  }
  if (promptId) {
    pendingStateReports.set(sideband.sessionId, report);
  }

  const event = {
    type: 'state',
    ...report,
    ...(promptId ? { promptId } : {}),
    // activeCwd is guaranteed by readAgentViewWorkerSidebandEnv and survives
    // a deleted cwd, unlike process.cwd(), which throws ENOENT.
    //
    // 日本語
    // activeCwd は readAgentViewWorkerSidebandEnv が存在を保証しており、作業ディレクトリが削除されても値が残る。
    // process.cwd() はその場合 ENOENT を投げるので、こちらを使う。
    cwd: report.cwd ?? sideband.activeCwd,
  } as const;
  const key = JSON.stringify(event);
  const sendAndRecord = async () => {
    if (key === lastStateReportKeys.get(sideband.sessionId)) {
      if (pendingStateReports.get(sideband.sessionId) === report) {
        pendingStateReports.delete(sideband.sessionId);
      }
      return;
    }

    try {
      await sendAgentViewWorkerEvent(event, env);
      lastStateReportKeys.set(sideband.sessionId, key);
      if (pendingStateReports.get(sideband.sessionId) === report) {
        pendingStateReports.delete(sideband.sessionId);
      }
      const currentPrompt = activePrompts.get(sideband.sessionId);
      if (
        event.promptId &&
        currentPrompt?.phase === 'accepted' &&
        (event.sessionState === 'idle' ||
          event.sessionState === 'completed' ||
          event.sessionState === 'stopped' ||
          event.sessionState === 'failed')
      ) {
        activePrompts.delete(sideband.sessionId);
      }
    } catch {
      lastStateReportKeys.delete(sideband.sessionId);
    }
  };
  const previous = stateReportChains.get(sideband.sessionId);
  const run = previous
    ? previous.catch(() => {}).then(sendAndRecord)
    : sendAndRecord();
  stateReportChains.set(sideband.sessionId, run);
  try {
    await run;
  } finally {
    if (stateReportChains.get(sideband.sessionId) === run) {
      stateReportChains.delete(sideband.sessionId);
    }
  }
}

// 【補足】15 秒ごとにハートビート（生存通知）を送るタイマーを開始する。supervisor はこれで
// ワーカーが生きているかを判断する【推測】。unref() でタイマーがプロセス終了を妨げないようにし、
// 戻り値の dispose() で停止できる。送信失敗は無視する。
export function startAgentViewWorkerHeartbeat(
  env: NodeJS.ProcessEnv = process.env,
  intervalMs = 15_000,
): AgentViewWorkerHeartbeat | undefined {
  if (!readAgentViewWorkerSidebandEnv(env)) return undefined;
  const interval = setInterval(() => {
    void sendAgentViewWorkerEvent({ type: 'heartbeat' }, env).catch(() => {});
  }, intervalMs);
  interval.unref?.();
  return {
    dispose() {
      clearInterval(interval);
    },
  };
}

// 【補足】テスト専用。モジュールスコープの状態をテスト間で持ち越さないよう全消去する。
export function resetAgentViewWorkerStateReportForTests(): void {
  lastStateReportKeys.clear();
  stateReportChains.clear();
  pendingStateReports.clear();
  activePrompts.clear();
}

// 【補足】supervisor から受け取った制御イベントを実行時に検証する型ガード。
// 共通で sequence（整数）と at（文字列）を要求し、type ごとに必須フィールドを確認する。
// answer の outcome は承認ダイアログの選択肢（一度だけ許可／常に許可／キャンセル等）のいずれかに限る。
function isAgentViewWorkerControlEvent(
  value: unknown,
): value is AgentViewWorkerControlEvent {
  if (
    !isRecord(value) ||
    !Number.isInteger(value['sequence']) ||
    typeof value['at'] !== 'string'
  ) {
    return false;
  }
  if (value['type'] === 'redraw') {
    return true;
  }
  if (value['type'] === 'stop') {
    return true;
  }
  if (value['type'] === 'prompt') {
    return (
      typeof value['promptId'] === 'string' && typeof value['text'] === 'string'
    );
  }
  return (
    value['type'] === 'answer' &&
    (value['text'] === undefined || typeof value['text'] === 'string') &&
    (value['callId'] === undefined || typeof value['callId'] === 'string') &&
    (value['outcome'] === undefined ||
      isAgentViewWorkerAnswerOutcome(value['outcome'])) &&
    (value['payload'] === undefined || isRecord(value['payload']))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAgentViewWorkerAnswerOutcome(value: unknown): boolean {
  return (
    value === 'proceed_once' ||
    value === 'proceed_always' ||
    value === 'proceed_always_project' ||
    value === 'proceed_always_user' ||
    value === 'modify_with_editor' ||
    value === 'restore_previous' ||
    value === 'cancel'
  );
}
