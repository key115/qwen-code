// Shared wire-format fixtures for the managed-agent SSE tests. Payloads are
// typed against the generated schema so a wire change fails to compile
// instead of leaving tests silently green.
//
// 日本語
// managed-agent の SSE テストで共有する、通信フォーマット（wire format）のフィクスチャ。
// ペイロードは生成スキーマの型で型付けしているので、通信仕様が変わると
// テストが黙って成功し続けるのではなくコンパイルエラーになる。
//
// 【補足】このファイルの役割: java-managed-agent-client.test.ts / use-managed-session.test.tsx などが
// 使う、SSE（Server-Sent Events）フレーム文字列やセッション JSON を組み立てるヘルパー群。
// SSE フレームは `id:` / `event:` / `data:` 行を CRLF で区切り、空行（\r\n\r\n）で 1 イベントが終わる。

import type {
  JavaAgentEvent,
  JavaAgentSession,
} from './java-managed-agent-client';

// 【補足】Java サーバーが送る「テキスト差分（item.output_text.delta）」イベントの JSON 文字列を作る。
// sequence はイベント通番で、SSE の id（再接続時の Last-Event-ID）にもなる。
export function javaDeltaEvent(sequence: number, text: string): string {
  const payload: JavaAgentEvent = {
    sequence,
    eventId: `evt_${sequence}`,
    sessionId: 'session-1',
    turnId: 'turn-1',
    type: 'item.output_text.delta',
    createdAt: sequence,
    data: { text },
    terminal: false,
  };
  return JSON.stringify(payload);
}

/** A complete item.output_text.delta SSE frame. （完結した item.output_text.delta の SSE フレーム） */
export function sseFrame(sequence: number, text: string): string {
  return `id: ${sequence}\r\nevent: item.output_text.delta\r\ndata: ${javaDeltaEvent(sequence, text)}\r\n\r\n`;
}

/** A complete item.output_text.delta SSE frame with an empty data object. （data が空オブジェクトの、完結した item.output_text.delta SSE フレーム） */
export function validEventFrame(sequence: number): string {
  const payload: JavaAgentEvent = {
    sequence,
    eventId: `evt_${sequence}`,
    sessionId: 'session-1',
    turnId: 'turn-1',
    type: 'item.output_text.delta',
    createdAt: sequence,
    data: {},
    terminal: false,
  };
  return `id: ${sequence}\r\nevent: item.output_text.delta\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
}

/** A well-formed SSE frame whose data payload is truncated JSON. （SSE フレームとしては正しいが、data が途中で切れた JSON になっているフレーム） */
// 【補足】JSON パース失敗時にクライアントがどう振る舞うか（エラー扱い・再同期など）を検証するために使う。
export function corruptFrame(
  sequence: number,
  name = 'item.output_text.delta',
): string {
  return `id: ${sequence}\r\nevent: ${name}\r\ndata: {"sequence":${sequence}\r\n\r\n`;
}

// 【補足】セッション取得 API の応答 JSON を作る。lastSequence はサーバーが把握している最新イベント通番で、
// クライアントが取りこぼし（ギャップ）を検出する基準になる。
export function javaSessionPayload(lastSequence: number): string {
  const payload: JavaAgentSession = {
    compactionRevision: 0,
    sessionId: 'session-1',
    agentId: 'dataworks_data_agent',
    status: 'active',
    title: 'Session',
    createdAt: 1,
    updatedAt: 1,
    lastSequence,
    capabilities: {
      tasks: true,
      artifacts: false,
      actions: false,
      workspaceTurns: false,
    },
  };
  return JSON.stringify(payload);
}
