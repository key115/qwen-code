// 【補足】このファイルの役割: 回復不能になった（失敗・回復ブロック状態の）セッションの内容を要約し、
// 新しいセッションへ引き継ぐ（handoff）ための最初のプロンプト文を組み立てる。
// 【補足】現時点でリポジトリ内の呼び出し元は managed-recovery-handoff.test.ts のみ（Grep で確認）。
// 【推測】回復メッセージ（managed-recovery-messages.ts の handoff 系文言）と組み合わせて使う想定。
import type {
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

// 【補足】引き継ぎ結果。元セッション ID・ワークスペース情報・エージェント ID と、新セッションに
// 送る本文 text、および本文が上限で切り詰められたかを示す truncated。
export interface ManagedRecoveryHandoff {
  sourceSessionId: string;
  workspaceId?: string;
  cwdRelative?: string;
  agentId?: string;
  text: string;
  truncated: boolean;
}

// 【補足】引き継ぎ本文全体の上限は UTF-8 で 32 KiB。
const MAX_BYTES = 32 * 1024;
const encoder = new TextEncoder();

// 【補足】文字列を UTF-8 のバイト数 budget 以内に切り詰める。バイト単位で切ると多バイト文字の途中で
// 切れうるが、`stream: true` でデコードすると末尾の不完全な文字は出力されない（文字化けを防ぐ）。
function clip(text: string, budget: number): string {
  const bytes = encoder.encode(text);
  return bytes.length <= budget
    ? text
    : new TextDecoder('utf-8', { fatal: false }).decode(
        bytes.subarray(0, budget),
        { stream: true },
      );
}

// 【補足】'accepted' イベント（ユーザー入力の受理）の data.prompt からテキストブロックだけを抽出する。
function userText(event: ManagedAgentSessionEvent): string {
  if (
    event.type !== 'accepted' ||
    !event.data ||
    typeof event.data !== 'object'
  )
    return '';
  const prompt = (event.data as Record<string, unknown>)['prompt'];
  if (!Array.isArray(prompt)) return '';
  return prompt
    .flatMap((block: unknown) => {
      if (!block || typeof block !== 'object') return [];
      const item = block as Record<string, unknown>;
      return (item['type'] === 'text' || item['type'] === 'input_text') &&
        typeof item['text'] === 'string'
        ? [item['text']]
        : [];
    })
    .join('\n');
}

// 【補足】引き継ぎ本文を組み立てる。headings は多言語化された見出し文言。
// 1. ヘッダー: 導入文・元セッション ID・不確実な点（回復理由コードと該当ターン ID）。
// 2. タスク: セッションタイトルと最後のユーザー入力（それぞれ上限付きで切り詰め）。
// 3. 確定済みのやり取り: 'completed' になったターンだけを新しい順に走査し、ユーザー入力と
//    assistant_delta を連結した回答をブロック化。予算を超えたらそこで打ち切る
//    （unshift で先頭に足すので、最終的な並びは古い順になる）。
// 4. 切り詰めが発生した（履歴不完全を含む）場合は末尾に truncated の見出しを付ける。
// 完了していないターン（失敗の原因となった処理）は「確定済み」に含めず、ヘッダーで不確実として扱う。
export function buildManagedRecoveryHandoff(
  summary: ManagedAgentSessionSummary,
  events: readonly ManagedAgentSessionEvent[],
  headings: {
    introduction: string;
    source: string;
    task: string;
    confirmed: string;
    uncertain: string;
    truncated: string;
  },
  incompleteHistory = false,
): ManagedRecoveryHandoff {
  const completed = new Set(
    events
      .filter((event) => event.type === 'completed')
      .map((event) => event.turnId),
  );
  const users = events.filter((event) => event.type === 'accepted');
  const lastUser = users.at(-1);
  const reason =
    summary.recovery?.reasonCode ?? summary.failure?.code ?? 'unknown';
  const header =
    `${headings.introduction}\n${headings.source}: ${clip(summary.sessionId, 256)}\n` +
    `${headings.uncertain}: ${clip(reason, 1024)}; ${summary.recovery?.turnId ?? summary.activeTurnId ?? ''}\n`;
  const task =
    `${headings.task}:\n${clip(summary.title, 1024)}\n` +
    `${clip(lastUser ? userText(lastUser) : '', 8 * 1024)}\n`;
  let text = header + task;
  let truncated =
    incompleteHistory ||
    encoder.encode(summary.title).length > 1024 ||
    encoder.encode(reason).length > 1024 ||
    (lastUser !== undefined &&
      encoder.encode(userText(lastUser)).length > 8 * 1024);
  const marker = `\n${headings.truncated}\n`;
  const budget = MAX_BYTES - encoder.encode(marker).length;
  const blocks: string[] = [];
  for (const user of [...users].reverse()) {
    if (!completed.has(user.turnId)) continue;
    const answer = events
      .filter(
        (event) =>
          event.turnId === user.turnId && event.type === 'assistant_delta',
      )
      .flatMap((event) => {
        const data =
          event.data && typeof event.data === 'object'
            ? (event.data as Record<string, unknown>)
            : {};
        return typeof data['text'] === 'string' ? [data['text']] : [];
      })
      .join('');
    const block = `\n${headings.confirmed}\nUser:\n${userText(user)}\nAssistant:\n${answer}\n`;
    if (encoder.encode(text + block + blocks.join('')).length > budget) {
      truncated = true;
      break;
    }
    blocks.unshift(block);
  }
  text += blocks.join('');
  if (truncated) text += marker;
  return {
    sourceSessionId: summary.sessionId,
    workspaceId: summary.workspace?.workspaceId,
    cwdRelative: summary.workspace?.cwdRelative,
    agentId: summary.agentId,
    text,
    truncated,
  };
}
