/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MemoryLogger } from './config.js';
import {
  LTM_FIELDS,
  LTM_SINGLE_VALUE,
  LTM_TRIM_ORDER,
  type LtmField,
} from './schema.js';

// 【補足】このファイルの役割: 記憶データを「LLM のプロンプトに入れるテキスト」に整形する関数群（DB には触らない）。
// 最終的にシステムプロンプトへ入る記憶ブロックは renderMemoryBlock() が作る次の 4 セクション:
//   <user_profile>（LTM）/ <recent>（STM）/ <retrieved>（直近の検索結果）/ <personalized_user_memories>（WM）
// 主な利用者: memory/preload.ts（user_profile・recent の描画）、memory/session.ts（記憶ブロック全体と検索結果の描画）、
// memory/retrieval.ts（直近ターンの描画）。記憶ブロックは orchestrator/live-session.ts で
// MEMORY_SYSTEM_PROMPT（tools.ts）と一緒にシステムプロンプトへ連結される。

// 【補足】描画に必要なターン情報（recorder.ts の DialogueTurn と同じ形の部分集合）。
export interface RenderTurn {
  turnIdx: number;
  userText: string;
  userTs: string;
  userEpoch: number;
  asstText: string;
  asstTs: string;
  asstEpoch: number;
  interrupted?: boolean;
}

// 【補足】dialogue_segments テーブルの 1 行 + 検索時の付加情報（score / similarity / from_tail）。
// from_tail=true は DB 上のセグメントではなく、まだ保存前の直近ターン（id=-1）から作った疑似セグメント。
export interface DialogueSegmentRow {
  id: number;
  session_id: string | null;
  turn_from: number;
  turn_to: number;
  n_turns: number;
  start_ts: string;
  end_ts: string;
  start_epoch: number;
  end_epoch: number;
  body: string;
  cut_reason: string;
  n_chars?: number;
  score?: number;
  similarity?: number;
  from_tail?: boolean;
}

// 【補足】stm_env テーブル（画面/カメラ観察メモ）の 1 行 + 検索スコア。
export interface EnvObservationRow {
  id: number;
  content: string;
  created_at: string;
  created_ts: number;
  src_session: string | null;
  active: number;
  observed_at?: string;
  score?: number;
  from_tail?: boolean;
}

// 【補足】<recent> に描画する STM 項目。記録日は recorded_at（preload の SelectedStm）か created_at のどちらかで受け取る。
export interface RecentItem {
  content: string;
  status: string;
  recorded_at?: string;
  created_at?: string;
}

// 【補足】ユーザーの割り込みで途中終了したアシスタント応答の末尾に付ける印（中国語で「ユーザーに遮られた」）。
// MEMORY_SECTIONS: 記憶ブロックの XML 風タグ名と並び順。`as const` で要素を文字列リテラル型の readonly タプルにしている。
// SOURCE_PREFIXES: <retrieved> 内の各結果行の先頭に付け、会話由来か視覚観察由来かを LLM に示す接頭辞。
export const INTERRUPTED_MARKER = '（被用户打断）';
export const MEMORY_SECTIONS = [
  'user_profile',
  'recent',
  'retrieved',
  'personalized_user_memories',
] as const;
export const SOURCE_PREFIXES = {
  dialogue: '[dialogue] ',
  env: '[visual] ',
} as const;

// 【補足】文字数をコードポイント単位で数える。JavaScript の string.length は UTF-16 のコード単位数なので、
// 絵文字や一部の漢字（サロゲートペア）を 2 文字と数えてしまう。スプレッド構文 [...text] は文字単位に分割する。
// 記憶機能の文字数上限はすべてこの関数（または同等の [...x].length）で判定している。
export function charLength(text: string): number {
  return [...text].length;
}

// 【補足】1 ターンを「   [時刻] User: …」「   [時刻] Assistant: …」の行にする。先頭の空白 3 つは
// renderRetrievedSection() が「これは結果の見出し行ではなく本文行」と判別するための目印でもある。
export function renderTurnLines(turn: RenderTurn): string[] {
  const lines = [`   [${turn.userTs}] User: ${turn.userText}`];
  if (turn.asstText) {
    lines.push(
      `   [${turn.asstTs}] Assistant: ${turn.asstText}${turn.interrupted ? INTERRUPTED_MARKER : ''}`,
    );
  }
  return lines;
}

// 【補足】セグメントの本文（dialogue_segments.body に保存され、検索結果としてそのままプロンプトに出る）。
export function renderSegmentBody(turns: readonly RenderTurn[]): string {
  return turns.flatMap(renderTurnLines).join('\n');
}

// 【補足】全文検索インデックス用のテキスト。時刻や「User:」などのラベルを除き、発話本文だけを空白で連結する
// （ラベルが検索語に一致してノイズになるのを防ぐ）。session.ts の writeSegment() が indexText() に通して FTS に入れる。
export function renderSegmentIndexText(turns: readonly RenderTurn[]): string {
  return turns
    .flatMap((turn) => [turn.userText, turn.asstText])
    .filter((part) => part.trim())
    .join(' ');
}

// 【補足】会話検索の結果を番号付きで描画する。例:
//   1. [2026-08-10 20:01:02 ~ 2026-08-10 20:03:10, 4 turns]
//      [2026-08-10 20:01:02] User: …
export function renderDialogueResults(
  segments: readonly DialogueSegmentRow[],
): string {
  return segments
    .flatMap((row, index) => [
      `${index + 1}. [${row.start_ts} ~ ${row.end_ts}, ${row.n_turns} turns]`,
      ...(row.body.trimEnd() ? [row.body.trimEnd()] : []),
    ])
    .join('\n');
}

// 【補足】ローカルタイムゾーンでの 'YYYY-MM-DD' / 'YYYY-MM-DD HH:MM:SS'。STM の期限判定（preload.ts）でも使う。
// （recorder.ts の formatTimestamp() と同じ書式の重複実装）
export function formatLocalDate(moment: Date): string {
  const part = (value: number) => String(value).padStart(2, '0');
  return `${moment.getFullYear()}-${part(moment.getMonth() + 1)}-${part(moment.getDate())}`;
}

export function formatLocalTimestamp(moment: Date): string {
  const part = (value: number) => String(value).padStart(2, '0');
  return `${formatLocalDate(moment)} ${part(moment.getHours())}:${part(moment.getMinutes())}:${part(moment.getSeconds())}`;
}

// 【補足】視覚観察の検索結果を「番号. [観察時刻] 内容」の行にする。observed_at が無ければ created_ts（Unix 秒）から作る。
export function renderEnvResults(
  observations: readonly EnvObservationRow[],
): string {
  return observations
    .filter((row) => row.content.trim())
    .map((row, index) => {
      const stamp =
        row.observed_at ||
        formatLocalTimestamp(new Date(row.created_ts * 1000));
      return `${index + 1}. [${stamp}] ${row.content.replace(/\s+/gu, ' ').trim()}`;
    })
    .join('\n');
}

// 【補足】LTM を <user_profile> 用の箇条書きにする。例: 「- Name: 張三」「- Interests: 登山、写真」。
// maxChars（既定 800）を超える場合は、LTM_TRIM_ORDER（relationships → interests → … の順）に
// フィールドを丸ごと空にして再描画し、収まるまで繰り返す。削ったフィールド名は trimmed で返す。
// name と occupation_or_role は削除順に無いので常に残る。
export function renderUserProfile(
  values: Partial<Record<LtmField, string[]>>,
  maxChars = 800,
  log: MemoryLogger = () => {},
): { text: string; trimmed: LtmField[] } {
  const working = new Map(
    LTM_FIELDS.map(([key]) => [
      key,
      (values[key] ?? []).map((value) => value.trim()).filter(Boolean),
    ]),
  );
  const build = () =>
    LTM_FIELDS.flatMap(([key, label]) => {
      const entries = working.get(key) ?? [];
      return entries.length
        ? [
            `- ${label}: ${LTM_SINGLE_VALUE.has(key) ? entries[0] : entries.join('、')}`,
          ]
        : [];
    }).join('\n');
  const trimmed: LtmField[] = [];
  let text = build();
  for (const field of LTM_TRIM_ORDER) {
    if (charLength(text) <= maxChars) break;
    if (working.get(field)?.length) {
      working.set(field, []);
      trimmed.push(field);
      text = build();
    }
  }
  if (trimmed.length) log('memory.preload.ltm_trimmed', { fields: trimmed });
  return { text, trimmed };
}

// 【補足】STM を <recent> 用の行にする。例: 「- [upcoming][recorded at 2026-08-10] 面接（2026年8月12日）」。
// 本文中の改行・連続空白は 1 つの空白にまとめる（1 項目 = 1 行を保つため）。
export function renderRecent(items: readonly RecentItem[]): string {
  return items
    .flatMap((item) => {
      const content = item.content.replace(/\s+/gu, ' ').trim();
      return content
        ? [
            `- [${item.status}][recorded at ${item.recorded_at ?? item.created_at ?? ''}] ${content}`,
          ]
        : [];
    })
    .join('\n');
}

// 【補足】検索結果の見出し行（空白で始まらない行）の先頭に '[dialogue] ' か '[visual] ' を付ける。
// 本文行（renderTurnLines の空白始まりの行）と空行はそのまま。
export function renderRetrievedSection(
  body: string,
  source: 'dialogue' | 'env' = 'dialogue',
): string {
  return body
    .split('\n')
    .map((line) =>
      line && !line.startsWith(' ')
        ? `${SOURCE_PREFIXES[source]}${line}`
        : line,
    )
    .join('\n');
}

// 【補足】会話検索の結果を <retrieved> 用に描画し、maxChars（retrievedMaxChars）に収める。
// 1. 全件で描画し、収まればそれを返す
// 2. 収まらなければ最後（スコアの最も低い）のセグメントを 1 つずつ外して再描画する
// 3. 1 件だけでも収まらない場合は、その描画結果を行単位で上限まで切り詰める（改行 1 文字も数える）
// maxChars を省略すると上限なし。
export function renderRetrievedBlock(
  segments: readonly DialogueSegmentRow[],
  maxChars?: number,
): string {
  const kept = [...segments];
  let rendered = '';
  while (kept.length) {
    rendered = renderRetrievedSection(renderDialogueResults(kept));
    if (maxChars === undefined || charLength(rendered) <= maxChars)
      return rendered;
    if (kept.length === 1) break;
    kept.pop();
  }
  if (!rendered || maxChars === undefined) return rendered;
  const lines: string[] = [];
  let used = 0;
  for (const line of rendered.split('\n')) {
    const cost = charLength(line) + (lines.length ? 1 : 0);
    if (lines.length && used + cost > maxChars) break;
    lines.push(line);
    used += cost;
  }
  return lines.join('\n');
}

// 【補足】記憶ブロック全体を組み立てる（session.ts の renderPrompt() から呼ばれる）。出力例:
//   <user_profile>\n- Name: …\n</user_profile>\n\n<recent>\n</recent>\n\n<retrieved>…
// 中身が空のセクションも空タグとして必ず出す（MEMORY_SYSTEM_PROMPT が「空のセクションはまだ何も無いという意味」と説明しているため）。
// 各中身の前後の余分な改行は取り除く。
export function renderMemoryBlock(
  values: {
    userProfile?: string;
    recent?: string;
    retrieved?: string;
    personalizedUserMemories?: string;
  } = {},
): string {
  const contents = [
    values.userProfile,
    values.recent,
    values.retrieved,
    values.personalizedUserMemories,
  ];
  return MEMORY_SECTIONS.map((section, index) => {
    const content = (contents[index] ?? '').replace(/^\n+|\n+$/gu, '');
    return `<${section}>\n${content ? `${content}\n` : ''}</${section}>`;
  }).join('\n\n');
}
