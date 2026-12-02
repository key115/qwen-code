/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resume-mode adapter: replays a real qwen-code session JSONL
 * (~/.qwen/projects/<dir>/chats/<id>.jsonl) as neutral StreamEvents so the
 * OpenTUI backend renders real conversations without API credentials.
 *
 * Session line shape: { type: 'user'|'assistant'|'system', message: { role, parts:
 * [{ text?, thought?, functionCall?, functionResponse? }] } }.
 *
 * 日本語
 * 再開（resume）モード用アダプター: 実際の qwen-code セッションの JSONL
 * （~/.qwen/projects/<dir>/chats/<id>.jsonl）を中立的な StreamEvent 列として再生し、
 * OpenTUI バックエンドが API 認証情報なしで実際の会話を描画できるようにする。
 *
 * セッションの 1 行の形: { type: 'user'|'assistant'|'system', message: { role, parts:
 * [{ text?, thought?, functionCall?, functionResponse? }] } }。
 */

// 【補足】このファイルの役割: 保存済みセッションログ（JSONL = 1 行 1 JSON）を読み、
// ライブ実行時と同じ OpenTuiStreamEvent（./event-adapter.ts で定義）の配列に変換する。
// これにより、描画側（トランスクリプト表示）はライブ実行と履歴再生を同じコードで扱える。
// 【推測】現在は本番コードからの import は見当たらず、transcript-adapter.test.ts と
// 開発・デバッグ用途（認証なしで実会話を描画する POC）で使われている。
// 関連: ./event-adapter.ts（extractStructuredResult / renderResultDisplay / formatToolArgs）。

import { readFileSync } from 'node:fs';
import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import {
  extractStructuredResult,
  formatToolArgs,
  renderResultDisplay,
  type OpenTuiStreamEvent,
} from './event-adapter.js';

// 【補足】Gemini API 形式の Content.parts の 1 要素（テキスト / 思考 / 関数呼び出し / 関数応答）。
interface SessionPart {
  text?: string;
  thought?: boolean;
  functionCall?: { id?: string; name?: string; args?: unknown };
  functionResponse?: { id?: string; response?: unknown };
}
interface SessionLine {
  type?: string;
  /** ISO 8601 record time; ink's resume stamps it on the first display run. （ISO 8601 形式の記録時刻。Ink の再開処理は最初の表示ランにこれを刻印する） */
  timestamp?: string;
  message?: { role?: string; parts?: SessionPart[] };
}

export interface TranscribeOptions {
  /** Maps a raw tool name to a display title (e.g. registry displayName). （生のツール名を表示用タイトルへ変換する（例: ツールレジストリの displayName）） */
  toolTitle?: (name: string) => string | undefined;
}

// 【補足】変換結果。events は描画用イベント列、prompts はユーザー入力（スラッシュコマンド含む）の
// 一覧（【推測】入力履歴（上キーで呼び出す履歴）の復元用）。
export interface TranscriptResult {
  events: OpenTuiStreamEvent[];
  prompts: string[];
}

// 【補足】transcribeSession() のイベント部分だけを返す簡易版。
export function transcriptToEvents(
  jsonl: string,
  opts: TranscribeOptions = {},
): OpenTuiStreamEvent[] {
  return transcribeSession(jsonl, opts).events;
}

// 【補足】JSONL 文字列を 1 行ずつ JSON.parse し、レコード種別ごとにイベントへ変換する本体。
// レコード種別と変換先:
//   - user      → 'user' イベント（サブタイプ付きの副次的レコードは mid_turn_user_message 以外スキップ）
//   - system    → 表示対象のスラッシュコマンド実行のみ 'user' イベント
//   - tool_result → 'tool-result' または 'tool-output'、続けて 'tool-end'
//   - assistant → 'thinking' / 'thinking-end' / 'tool-start' / 'tool-args' / 'text'
// 最後に必ず 'done' を追加する。壊れた行（JSON パース失敗）は黙って読み飛ばす。
// 【補足】ID を持たない functionCall には `tool-N` の連番 ID を振り、pendingIdlessIds（FIFO キュー）
// に積んでおく。callId のない tool_result は、そのキューの先頭から ID を取り出して対応付ける。
export function transcribeSession(
  jsonl: string,
  opts: TranscribeOptions = {},
): TranscriptResult {
  const events: OpenTuiStreamEvent[] = [];
  const prompts: string[] = [];
  let toolSeq = 0;
  const pendingIdlessIds: string[] = [];
  for (const line of jsonl.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let o: SessionLine & {
      subtype?: string;
      systemPayload?: {
        phase?: string;
        rawCommand?: string;
        hiddenInvocation?: boolean;
        displayText?: string;
        attachmentReferences?: unknown[];
      };
      toolCallResult?: {
        callId?: string;
        status?: string;
        resultDisplay?: unknown;
      };
    };
    try {
      o = JSON.parse(t) as typeof o;
    } catch {
      continue;
    }
    const parts = o.message?.parts ?? [];
    if (o.type === 'user') {
      // Subtyped user records are side-band (goal_runtime, cron, …) except
      // mid_turn_user_message — U-32 steering, a real user message ink
      // replays on resume.
      // サブタイプ付きの user レコードは副次的なもの（goal_runtime、cron など）なので除外する。
      // ただし mid_turn_user_message は例外: U-32 のステアリング（ターン途中の割り込み指示）で、
      // Ink も再開時に再生する本物のユーザーメッセージである。
      if (o.subtype && o.subtype !== 'mid_turn_user_message') continue;
      const partsText = parts
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text as string)
        .join('\n');
      // Ink's resume resolution (resumeHistoryUtils): the parts are the
      // model-facing content (@-expanded, ACP-prefixed) — the row shows the
      // typed text, with a placeholder for image-only steers, and only falls
      // back to the parts when the record predates displayText.
      // Ink の再開時の解決規則（resumeHistoryUtils）に合わせる: parts はモデル向けの内容
      // （@ 参照の展開済み、ACP の接頭辞付き）なので、行には入力されたままのテキスト（displayText）を
      // 表示する。画像だけのステアリングならプレースホルダーを表示し、displayText 導入以前の
      // レコードの場合だけ parts にフォールバックする。
      const hasAttachmentReferences =
        Array.isArray(o.systemPayload?.attachmentReferences) &&
        o.systemPayload.attachmentReferences.length > 0;
      const text =
        o.systemPayload?.displayText ||
        (hasAttachmentReferences
          ? '[User message with attachments]'
          : partsText);
      if (text) {
        events.push({ type: 'user', text });
        prompts.push(text);
      }
      continue;
    }
    // 【補足】system レコードのうち、ユーザーが実行したスラッシュコマンドの「呼び出し」段階で、
    // 非表示指定でないものだけをユーザー行として再生する。
    if (o.type === 'system') {
      if (
        o.subtype === 'slash_command' &&
        o.systemPayload?.phase === 'invocation' &&
        o.systemPayload?.rawCommand &&
        !o.systemPayload?.hiddenInvocation
      ) {
        const cmd = o.systemPayload.rawCommand;
        events.push({ type: 'user', text: cmd });
        prompts.push(cmd);
      }
      continue;
    }
    if (o.type === 'tool_result' && !isInternalCodeModeToolResult(o)) {
      const r = o.toolCallResult ?? {};
      const id = r.callId ?? pendingIdlessIds.shift() ?? `tool-${++toolSeq}`;
      if (r.resultDisplay) {
        // A structured payload rides as tool-result so the tool card keeps its
        // own renderer; flattened text stays the incremental event, as in the
        // live path. Bare `String(obj)` would render "[object Object]".
        // 構造化ペイロード（diff など）は tool-result として渡し、ツールカードが専用の描画を
        // 保てるようにする。平坦なテキストはライブ経路と同様に増分イベント（tool-output）のままにする。
        // 素の `String(obj)` では "[object Object]" と表示されてしまう。
        const structured = extractStructuredResult(r.resultDisplay);
        if (structured) {
          events.push({ type: 'tool-result', id, display: '', ...structured });
        } else {
          events.push({
            type: 'tool-output',
            id,
            output: renderResultDisplay(r.resultDisplay),
          });
        }
      }
      const status = r.status ?? 'success';
      const ok = status !== 'error' && status !== 'cancelled';
      events.push({
        type: 'tool-end',
        id,
        success: ok,
        summary: ok ? 'ok' : status === 'cancelled' ? 'cancelled' : 'error',
      });
      continue;
    }
    // 【補足】assistant レコードは parts を順に走査する。思考（thought）パートが続く間は
    // thinking イベントを出し、思考以外が来たら thinking-end で閉じる。
    // 記録時刻（timestamp）は最初のテキストパートにだけ付与する（Ink の再開表示と同じ）。
    if (o.type === 'assistant') {
      let thinkingOpen = false;
      const recorded = o.timestamp ? Date.parse(o.timestamp) : NaN;
      let stamped = false;
      for (const p of parts) {
        if (p.thought && p.text) {
          events.push({ type: 'thinking', delta: p.text });
          thinkingOpen = true;
        } else {
          if (thinkingOpen) {
            events.push({ type: 'thinking-end' });
            thinkingOpen = false;
          }
          if (p.functionCall) {
            const name = p.functionCall.name ?? 'tool';
            let id = p.functionCall.id;
            if (!id) {
              id = `tool-${++toolSeq}`;
              pendingIdlessIds.push(id);
            }
            events.push({
              type: 'tool-start',
              id,
              tool: name,
              title: opts.toolTitle?.(name) ?? name,
            });
            const args = formatToolArgs(
              p.functionCall.args as Record<string, unknown> | undefined,
            );
            if (args) events.push({ type: 'tool-args', id, args });
          } else if (p.text) {
            const stamp =
              !stamped && Number.isFinite(recorded)
                ? { timestamp: recorded }
                : {};
            stamped = true;
            events.push({ type: 'text', delta: p.text, ...stamp });
          }
        }
      }
      if (thinkingOpen) events.push({ type: 'thinking-end' });
    }
  }
  events.push({ type: 'done' });
  return { events, prompts };
}

// 【補足】JSONL ファイルを同期読み込みしてイベント列に変換する。
export function loadTranscriptEvents(path: string): OpenTuiStreamEvent[] {
  return transcriptToEvents(readFileSync(path, 'utf8'));
}
