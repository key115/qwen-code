import type { ACPToolCall, Message } from './types.js';
import {
  isBackgroundSubAgentToolCall,
  isSubAgentToolCall,
} from './toolClassification.js';

// 【補足】このファイルの役割: メッセージ一覧で、連続する「サブエージェント起動だけのツールグループ」を
// 1 つの「Parallel agents（並列エージェント）」ボックスにまとめる表示用の後処理（第 2 段階のグループ化）。
// 呼び出し元: components/MessageList.tsx の groupParallelAgents()（ラッパー）経由で描画前に実行される。
// 判定に使う isSubAgentToolCall / isBackgroundSubAgentToolCall は toolClassification.ts にある。

// 【補足】表示用アイテムのユニオン型: 普通のメッセージ 1 件、または並列エージェントのまとまり。
export type ParallelAgentDisplayItem =
  | {
      type: 'message';
      key: string;
      message: Message;
    }
  | {
      type: 'parallel_agents';
      key: string;
      turnId: string;
      agents: ACPToolCall[];
      /**
       * Wall-clock time of the first grouped launch, carried so the grouped
       * box reveals its time on hover exactly like a standalone message row.
       *
       * 日本語
       * まとめた中で最初の起動の実時間。これを持たせることで、まとめたボックスでも
       * 単独のメッセージ行と同じようにホバー時に時刻を表示できる。
       */
      timestamp?: number;
    };

// Synthetic compact summaries carry a folded thought next to their single
// tool, so this second-stage grouping must leave those rows intact.
// 合成されたコンパクト表示の要約（id が 'summary-' 始まり）は、単一ツールの横に折りたたんだ思考を
// 持っているため、この第 2 段階のグループ化ではそれらの行を壊さずにそのまま残す必要がある。
// 【補足】「ツールが 1 つだけで、それがサブエージェント呼び出し」の tool_group なら true。
export function isAgentOnlyToolGroup(message: Message): boolean {
  return (
    message.role === 'tool_group' &&
    !message.id.startsWith('summary-') &&
    message.tools.length === 1 &&
    isSubAgentToolCall(message.tools[0])
  );
}

// 【補足】上と同じ条件に加え、そのサブエージェントがバックグラウンド実行のときだけ true。
function isBackgroundAgentOnlyToolGroup(message: Message): boolean {
  return (
    message.role === 'tool_group' &&
    !message.id.startsWith('summary-') &&
    message.tools.length === 1 &&
    isBackgroundSubAgentToolCall(message.tools[0])
  );
}

function isBackgroundLaunchNarration(message: Message): boolean {
  // The daemon often streams short main-agent thought text between background
  // launches, e.g. "agent A is running, now starting agent B". The CLI treats
  // those as internal launch narration and shows a single Parallel agents box.
  // Only skip thought-only messages here; any user-facing assistant content
  // still breaks the group and remains visible.
  // daemon はバックグラウンド起動の合間に、メインエージェントの短い思考テキスト
  // （例:「エージェント A が実行中、次にエージェント B を起動する」）をよくストリームしてくる。
  // CLI はそれを内部的な起動の実況として扱い、Parallel agents ボックスを 1 つだけ表示する。
  // ここで読み飛ばすのは思考だけのメッセージに限る。ユーザー向けのアシスタント本文があれば
  // グループはそこで途切れ、本文は表示されたまま残る。
  return message.role === 'thinking';
}

/**
 * 【補足】メッセージ配列を先頭から走査し、表示アイテム配列を作る。
 * 1. バックグラウンドのサブエージェント起動が連続していれば（間の思考メッセージは読み飛ばしてよい）、
 *    2 件以上ならまとめて 'parallel_agents' にする。読み飛ばした思考は表示されなくなる。
 * 2. 1 に当てはまらなければ、フォアグラウンドも含むサブエージェント起動が「間を空けずに」2 件以上
 *    連続している場合にまとめる。
 * 3. それ以外は 'message' としてそのまま 1 件ずつ出す。
 * 例: [agentA(bg), 思考, agentB(bg), 本文] → [parallel_agents(A,B), message(本文)]
 */
export function groupParallelAgents(
  messages: Message[],
): ParallelAgentDisplayItem[] {
  const items: ParallelAgentDisplayItem[] = [];
  let index = 0;
  while (index < messages.length) {
    if (isBackgroundAgentOnlyToolGroup(messages[index])) {
      const grouped: Message[] = [];
      let nextIndex = index;
      while (nextIndex < messages.length) {
        const current = messages[nextIndex];
        if (isBackgroundAgentOnlyToolGroup(current)) {
          grouped.push(current);
          nextIndex += 1;
          continue;
        }
        if (isBackgroundLaunchNarration(current)) {
          let nextAgentIndex = nextIndex + 1;
          while (
            nextAgentIndex < messages.length &&
            isBackgroundLaunchNarration(messages[nextAgentIndex])
          ) {
            nextAgentIndex += 1;
          }
          if (
            nextAgentIndex < messages.length &&
            isBackgroundAgentOnlyToolGroup(messages[nextAgentIndex])
          ) {
            // 【補足】思考の後に再びバックグラウンド起動が続くので、思考ごと読み飛ばして続行する。
            nextIndex = nextAgentIndex;
            continue;
          }
        }
        break;
      }

      if (grouped.length >= 2) {
        items.push({
          type: 'parallel_agents',
          key: `par-${grouped[0].id}`,
          turnId: grouped[0].id,
          agents: grouped.map(
            (message) => (message as { tools: ACPToolCall[] }).tools[0],
          ),
          timestamp: grouped[0].timestamp,
        });
        index = nextIndex;
        continue;
      }
    }

    if (isAgentOnlyToolGroup(messages[index])) {
      const start = index;
      while (index < messages.length && isAgentOnlyToolGroup(messages[index])) {
        index += 1;
      }
      if (index - start >= 2) {
        const grouped = messages.slice(start, index);
        items.push({
          type: 'parallel_agents',
          key: `par-${grouped[0].id}`,
          turnId: grouped[0].id,
          agents: grouped.map(
            (message) => (message as { tools: ACPToolCall[] }).tools[0],
          ),
          timestamp: grouped[0].timestamp,
        });
      } else {
        items.push({
          type: 'message',
          key: messages[start].id,
          message: messages[start],
        });
      }
    } else {
      items.push({
        type: 'message',
        key: messages[index].id,
        message: messages[index],
      });
      index += 1;
    }
  }
  return items;
}
