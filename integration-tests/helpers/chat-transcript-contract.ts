// 【補足】このファイルの役割: チャット履歴（transcript）のホスト横断契約テスト
// （integration-tests/chat-transcript-contract.test.ts）が使うアダプター群。
// daemon イベント列や ACP のセッション更新列を、SDK（@qwen-code/sdk/daemon）のトランスクリプト reducer に
// 通してブロック列にし、実行時ごとに変わるブロック ID を「内容由来の安定 ID」に置き換える。
// これにより、取り込み経路が違っても同じ会話なら同じブロック ID になるかを比較できる。
import { readFileSync } from 'node:fs';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonEvent,
  type DaemonTranscriptBlock,
  type DaemonTranscriptState,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../packages/web-shell/client/adapters/transcriptToMessages.js';

// 【補足】比較対象となるブロック列。compatible は「全ブロックに安定 ID を付けられ、重複も無かったか」。
// false のときは ID の比較自体が意味を持たない。
export interface TranscriptCandidate {
  readonly blocks: readonly DaemonTranscriptBlock[];
  readonly compatible: boolean;
}

interface AcpTranscriptProbeState extends TranscriptCandidate {
  readonly transcript: DaemonTranscriptState;
}

// 【補足】JSON Lines（1 行 1 JSON）形式のフィクスチャファイルを読み、各行をパースして配列で返す。
export function readJsonLines(path: string): unknown[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);
}

// 【補足】daemon イベント列（SSE で直接受け取る形）を正規化 → reducer でまとめてブロック列にし、安定 ID を付ける。
// now: 0 を固定で渡し、時刻による差が出ないようにしている。
export function adaptDirectDaemonEvents(
  events: readonly DaemonEvent[],
  scopeKey: string,
): TranscriptCandidate {
  const transcript = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState({ now: 0 }),
    events.flatMap((event) => normalizeDaemonEvent(event)),
    { now: 0 },
  );
  return projectStableTranscriptBlockIds(transcript.blocks, scopeKey);
}

// 【補足】ACP（Agent Client Protocol）のセッション更新を 1 件ずつ `session_update` 型の daemon イベントに包んで
// reducer に流し込む。reduce の累積値に transcript 状態とその時点の安定 ID 付きブロックを持つ。
// maxBlocks を無制限にして、古いブロックが切り捨てられないようにしている。
export function adaptAcpTranscriptUpdates(
  updates: readonly unknown[],
  scopeKey: string,
): TranscriptCandidate {
  return updates.reduce<AcpTranscriptProbeState>(
    (state, update) => {
      const transcript = reduceDaemonTranscriptEvents(
        state.transcript,
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          data: { update },
        }),
        { now: 0, maxBlocks: Number.MAX_SAFE_INTEGER },
      );
      return {
        transcript,
        ...projectStableTranscriptBlockIds(transcript.blocks, scopeKey),
      };
    },
    {
      transcript: createDaemonTranscriptState({
        now: 0,
        maxBlocks: Number.MAX_SAFE_INTEGER,
      }),
      blocks: [],
      compatible: true,
    },
  );
}

// 【補足】各ブロックの実行時 ID を、`<kind>-<ハッシュ>` 形式の安定 ID に置き換える。ハッシュの材料は
// scopeKey（会話の識別子）・ブロック種別・getBlockIdentity() が返す識別情報。
// 識別情報が取れないブロックや ID の重複があれば compatible = false にする。
// tool ブロックは親ブロック（parentBlockId）への参照も安定 ID に付け替える。
export function projectStableTranscriptBlockIds(
  blocks: readonly DaemonTranscriptBlock[],
  scopeKey: string,
): TranscriptCandidate {
  const stableIdByRuntimeId = new Map<string, string>();
  const seen = new Set<string>();
  let compatible = true;
  for (const block of blocks) {
    const identity = getBlockIdentity(block);
    if (!identity) {
      compatible = false;
      continue;
    }
    const id = `${block.kind}-${hashIdentity([
      scopeKey,
      block.kind,
      ...identity,
    ])}`;
    if (seen.has(id)) compatible = false;
    seen.add(id);
    stableIdByRuntimeId.set(block.id, id);
  }
  const projected = blocks.map((block) => {
    const id = stableIdByRuntimeId.get(block.id) ?? block.id;
    if (block.kind !== 'tool' || !block.parentBlockId) {
      return id === block.id ? block : { ...block, id };
    }
    return {
      ...block,
      id,
      parentBlockId:
        stableIdByRuntimeId.get(block.parentBlockId) ?? block.parentBlockId,
    };
  });
  return { blocks: projected, compatible };
}

// 【補足】ブロックを一意に識別する情報を、優先順に選ぶ:
//   tool → toolCallId、permission → requestId、記録 ID を持つ user → sourceRecordIds、
//   segmentId があればそれ、user/assistant/thought でそれ以外 → 識別不能（undefined）、
//   その他 → eventId（無ければ undefined）
function getBlockIdentity(
  block: DaemonTranscriptBlock,
): readonly string[] | undefined {
  if (block.kind === 'tool') return ['toolCallId', block.toolCallId];
  if (block.kind === 'permission') return ['requestId', block.requestId];
  if (
    block.kind === 'user' &&
    block.sourceRecordIds &&
    block.sourceRecordIds.length > 0
  ) {
    return ['sourceRecordIds', ...block.sourceRecordIds];
  }
  if (block.segmentId) return ['segmentId', block.segmentId];
  if (
    block.kind === 'user' ||
    block.kind === 'assistant' ||
    block.kind === 'thought'
  ) {
    return undefined;
  }
  return block.eventId === undefined
    ? undefined
    : ['eventId', String(block.eventId)];
}

// 【補足】識別情報を NUL 文字で連結し、FNV-1a 風の 32bit ハッシュと別の乗数による 32bit ハッシュを組み合わせた
// 16 桁の 16 進文字列を作る（暗号用途ではなく、決定的で衝突しにくい ID を作るため）。
// Math.imul は 32bit 整数の乗算、`>>> 0` は符号なし 32bit 整数への変換。
function hashIdentity(parts: readonly string[]): string {
  const value = parts.join('\u0000');
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
    second ^= second >>> 13;
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

// 【補足】「完全な履歴」から先頭 completeOffset 件を除いたものと、「途中から取り込んだ履歴（tail）」とで、
// ブロック ID の列、および Web Shell のメッセージ変換（transcriptBlocksToDaemonMessages）後の
// メッセージ ID と role の列が一致するかを返す。途中から再接続しても ID が安定していることの確認に使う。
export function stableTailIdentity(
  complete: TranscriptCandidate,
  tail: TranscriptCandidate,
  completeOffset = 1,
): boolean {
  if (!complete.compatible || !tail.compatible) return false;
  if (
    JSON.stringify(
      complete.blocks.slice(completeOffset).map((block) => block.id),
    ) !== JSON.stringify(tail.blocks.map((block) => block.id))
  ) {
    return false;
  }
  const completeMessages = transcriptBlocksToDaemonMessages(complete.blocks);
  const tailMessages = transcriptBlocksToDaemonMessages(tail.blocks);
  return (
    JSON.stringify(
      completeMessages
        .slice(completeOffset)
        .map((message) => [message.id, message.role]),
    ) ===
    JSON.stringify(tailMessages.map((message) => [message.id, message.role]))
  );
}
