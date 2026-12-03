/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode のプロセス内状態を「Config（所有者）→ セッション →
// エージェント」の単位で管理する。
// - 各エージェント（メインは agentId 無し、サブエージェントは agentId あり）につき、実行中セル
//   （CodeModeCell）は最大 1 つ、store（CodeModeStore）は 1 つ。
// - 主な呼び出し元: tools/code-mode.ts（getCodeModeCell / createCodeModeCell）、
//   host.ts の CodeModeHost.storeSnapshot()（loadStore）、config/config.ts（セッション ID 変更時や
//   破棄時の resetCodeModeSession）。
import type { ActiveConversation } from '../config/config.js';
import type { QueryLifecycle } from '../tools/tool-types.js';
import { CodeModeCell } from './cells.js';
import { restoreStore, type CodeModeStore } from './store.js';

// 【補足】store の読み込み結果（Promise）をキャッシュする枠。conversation と revision が
// 変わらない限り同じ Promise を使い回し、トランスクリプトの再読込を避ける。
interface StoreSlot {
  conversation?: ActiveConversation;
  revision?: number;
  /** A failed read is retried by the next script. （読み込みに失敗した場合、次のスクリプトで再試行される） */
  stale: boolean;
  store: Promise<CodeModeStore>;
}

interface AgentState {
  cell?: CodeModeCell;
  store?: StoreSlot;
}

interface SessionState {
  sessionId: string;
  agents: Map<string, AgentState>;
}

/** Keyed by the owning Config; a different session ID replaces all state. （所有者の Config をキーにする。セッション ID が変わると状態をすべて置き換える） */
// 【補足】WeakMap はキー（Config オブジェクト）への参照を弱く持つので、Config が GC されれば
// 対応する状態も自動で解放される（Java の WeakHashMap に相当）。
const sessions = new WeakMap<object, SessionState>();

// 【補足】owner のセッション状態を取得（無ければ作成）。セッション ID が変わっていたら、
// 旧セッションのセルを非同期に retire（取り消し・解放）してから新しい状態に差し替える。
// `void promise` は「待たずに捨てる」ことを明示する書き方（lint の floating promise 対策）。
function sessionOf(owner: object, sessionId: string): SessionState {
  let state = sessions.get(owner);
  if (state?.sessionId !== sessionId) {
    if (state) void retireCells(state);
    state = { sessionId, agents: new Map() };
    sessions.set(owner, state);
  }
  return state;
}

// 【補足】エージェント単位の状態を取得（無ければ作成）。メインエージェントは空文字キー。
function agentOf(state: SessionState, agentId?: string): AgentState {
  const key = agentId ?? '';
  let agent = state.agents.get(key);
  if (!agent) state.agents.set(key, (agent = {}));
  return agent;
}

function retireCells(state: SessionState): Promise<void[]> {
  return Promise.all(
    [...state.agents.values()].flatMap((agent) =>
      agent.cell ? [agent.cell.retire()] : [],
    ),
  );
}

// 【補足】現在のセッション・エージェントで実行中のセルを返す。CodeModeWait が cell_id の
// 照合に、CodeMode 本体が「既にセルがあるか」の確認に使う（tools/code-mode.ts）。
export function getCodeModeCell(
  owner: object,
  sessionId: string,
  agentId?: string,
): CodeModeCell | undefined {
  const state = sessions.get(owner);
  return state?.sessionId === sessionId
    ? state.agents.get(agentId ?? '')?.cell
    : undefined;
}

// 【補足】新しいセルを作って登録する。既にセルがあれば例外（1 エージェント 1 セル）。
// セルに渡すコールバック（releaseOwner）は、セル retire 時に自分自身をこの登録から外す。
// `agent.cell === cell` の確認は、既に別セルに置き換わっていた場合に誤って消さないため。
export function createCodeModeCell(
  owner: object,
  sessionId: string,
  agentId: string | undefined,
  lifecycle: QueryLifecycle,
): CodeModeCell {
  const agent = agentOf(sessionOf(owner, sessionId), agentId);
  if (agent.cell)
    throw new Error(
      'A CodeMode cell already exists for this agent. Wait for or cancel it before starting another script.',
    );
  const cell: CodeModeCell = new CodeModeCell(lifecycle, () => {
    if (agent.cell === cell) agent.cell = undefined;
  });
  agent.cell = cell;
  return cell;
}

/**
 * One store per session and agent; new sessions on the same owner start empty.
 * Only the main agent (no agentId) is restored from `conversation`, and it
 * reloads whenever the conversation revision changes. Subagent state is
 * process-local.
 *
 * 日本語
 * store はセッション・エージェントごとに 1 つ。同じ所有者でも新しいセッションは空から始まる。
 * `conversation`（会話トランスクリプト）から復元されるのはメインエージェント（agentId なし）
 * だけで、会話の revision が変わる（resume・rewind・reset など）たびに読み直す。
 * サブエージェントの store はプロセス内だけの状態。
 * 【補足】永続化は store.ts 参照: 各スクリプトの書き込み差分（storeWrites）がツール結果に
 * 埋め込まれてトランスクリプトに残り、復元時にそれを古い順に再生する。
 */
export async function loadStore(
  owner: object,
  sessionId: string,
  agentId?: string,
  conversation?: ActiveConversation,
  signal?: AbortSignal,
): Promise<CodeModeStore> {
  signal?.throwIfAborted();
  const agent = agentOf(sessionOf(owner, sessionId), agentId);
  const durable = agentId === undefined ? conversation : undefined;
  const revision = durable?.revision();
  const current = agent.store;
  if (
    current &&
    !current.stale &&
    current.conversation === durable &&
    current.revision === revision
  )
    return current.store;
  // 【補足】ここに来るのはキャッシュが無い・失効・会話が変わった場合。新しい復元 Promise を
  // 作って枠に入れる（同時に来た他の呼び出しは同じ Promise を共有する）。
  const slot: StoreSlot = {
    conversation: durable,
    revision,
    stale: false,
    store: restoreStore(durable, signal).catch((error: unknown) => {
      // A cancelled read must not leave the next cell waiting on the same I/O.
      // 取り消された読み込みのせいで、次のセルが同じ I/O を待ち続けることがあってはならない。
      // 【補足】そのため失敗時は stale にして、次回は新しく読み直させる。
      slot.stale = true;
      throw error;
    }),
  };
  agent.store = slot;
  return slot.store;
}

/** Session disposal/reset cancels live cells and drops every store. （セッションの破棄/リセット時に、実行中のセルを取り消し、全 store を破棄する） */
export async function resetCodeModeSession(owner: object): Promise<void> {
  const state = sessions.get(owner);
  sessions.delete(owner);
  if (state) await retireCells(state);
}
