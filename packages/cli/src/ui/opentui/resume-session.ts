/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resume wiring for the OpenTUI backend (PR1 slice 2): feeds the already-loaded
 * resumed session (`config.getResumedSessionData()`, populated from
 * `--resume <id>` / `--continue`) through the transcript adapter so the neutral
 * model replays the real history (user / assistant / tool / thought) exactly
 * like the original ink resume path feeds `buildResumedHistoryItems`.
 *
 * 日本語
 * OpenTUI バックエンド用のセッション再開（resume）配線（PR1 slice 2）。
 * すでに読み込み済みの再開セッション（`--resume <id>` / `--continue` で設定される
 * `config.getResumedSessionData()`）をトランスクリプトアダプター経由で流し、
 * 中立モデル（レンダラー非依存の表示モデル）が実際の履歴（ユーザー / アシスタント / ツール / 思考）を
 * 再生できるようにする。元の ink の再開経路が `buildResumedHistoryItems` に履歴を渡すのと同じ方法である。
 */

// 【補足】このファイルの役割: 保存済みセッションの会話履歴を、OpenTUI の表示用ストリームイベント
// （OpenTuiStreamEvent）の配列と、入力履歴（↑キーで呼び出すプロンプト一覧）に変換する薄いラッパー。
// 変換の流れ: ResumedSessionData → buildResumedHistoryItems（ui/utils/resumeHistoryUtils.ts、ink と共通）
//   → projectHistoryToStreamEvents（item-projection.ts）→ OpenTuiStreamEvent[]。
// 主な呼び出し元: session-picker.tsx（セッション一覧のプレビュー表示で resumeEventsFromSession を使う）。
import type { Config, ResumedSessionData } from '@qwen-code/qwen-code-core';
import { buildResumedHistoryItems } from '../utils/resumeHistoryUtils.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

// 【補足】Pick<T, K> は型 T から指定プロパティだけを抜き出した新しい型を作るユーティリティ型。
// 変換に必要な conversation と historyGaps だけを要求することで、テストや呼び出し側が
// ResumedSessionData 全体を用意しなくて済む。
export type ResumableSession = Pick<
  ResumedSessionData,
  'conversation' | 'historyGaps'
>;

/** Replays one loaded session as neutral events (ends with `done`). （読み込み済みのセッション 1 件を中立イベント列として再生する。末尾は `done` イベント） */
export function resumeEventsFromSession(
  sessionData: ResumableSession,
  config?: Config,
): OpenTuiStreamEvent[] {
  return projectHistoryToStreamEvents(
    buildResumedHistoryItems(sessionData, config ?? null),
    { config },
  );
}

/** History-eligible user prompts of one loaded session, replay order. （読み込み済みセッション 1 件のうち、入力履歴に載せてよいユーザープロンプトを再生順で返す） */
export function resumeUserPromptsFromSession(
  sessionData: ResumableSession,
  config?: Config,
): string[] {
  // 【補足】flatMap で「user 型の項目なら [text]、それ以外は []」を返し、user のテキストだけを平坦化して集める。
  return buildResumedHistoryItems(sessionData, config ?? null).flatMap(
    (item) => (item.type === 'user' ? [item.text] : []),
  );
}

/** Neutral resume events for the config's resumed session, if any. （config に再開セッションがあれば、その中立イベント列を返す。無ければ undefined） */
export function resumeEventsFromConfig(
  config: Config,
): OpenTuiStreamEvent[] | undefined {
  const sessionData = config.getResumedSessionData();
  if (!sessionData) return undefined;
  return resumeEventsFromSession(sessionData, config);
}

/** History-eligible prompts of the config's resumed session, if any. （config に再開セッションがあれば、入力履歴に載せるプロンプト一覧を返す。無ければ undefined） */
export function resumeUserPromptsFromConfig(
  config: Config,
): string[] | undefined {
  const sessionData = config.getResumedSessionData();
  if (!sessionData) return undefined;
  return resumeUserPromptsFromSession(sessionData, config);
}
