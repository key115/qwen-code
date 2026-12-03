/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { MemoryConfig, MemoryConnection, MemoryLogger } from './config.js';
import {
  complete,
  completionFailureDetails,
  isRecord,
  resolveCompletionConnection,
} from './completion.js';
import { UPDATER_PROMPT } from './prompts.js';
import { formatTimestamp } from './recorder.js';
import { parseEntries } from './wm.js';

export { UPDATER_PROMPT } from './prompts.js';

// 【補足】このファイルの役割: 通話終了後の「記憶統合（consolidation）」。通話中にモデルが書いた
// ワーキングメモリ（WM）を LLM（既定 qwen3.7-plus）に渡し、長期記憶 LTM（ltm_entries）と
// 短期記憶 STM（stm_items）への差分（patch）を JSON で出させ、DB に適用する。
// 流れ:
// 1. service.ts の finish() → MemoryConsolidationQueue.submit(session) でキューに積む
// 2. consolidateSnapshot(): 現在の LTM/STM と WM から入力を作り（formatUpdaterInput）、UpdaterClient で LLM を呼ぶ
// 3. 返答を parsePatch() で JSON 化し、applyPatch() で 1 トランザクションで DB に反映
// 4. 結果を updater_log テーブルに監査記録（同じ WM の再統合を防ぐ冪等性チェックにも使う）
// 統合された LTM/STM は、次回の通話開始時に preload.ts が読み込みプロンプトに入れる。

// 【補足】LTM フィールドの並び順（LLM への入力 JSON のキー順）。name だけが単一値、他は配列。
export const UPDATER_FIELD_ORDER = [
  'name',
  'occupation_or_role',
  'preferences',
  'routines',
  'interests',
  'long_term_goals',
  'relationships',
  'appearance',
] as const;
// 【補足】統合結果: applied = 差分を適用した / empty = LLM が「変更なし」と答えた /
// failed = LLM 呼び出しや解析に失敗した / skipped = WM が空・LLM 利用不可・終了処理中で実行しなかった。
export type ConsolidationStatus = 'applied' | 'empty' | 'failed' | 'skipped';
// 【補足】LLM への入力の素材。ltmValues はフィールド → 値の配列、stmRows は有効な STM の DB 行。
export interface UpdaterInput {
  ltmValues: Record<string, string[]>;
  stmRows: ReadonlyArray<Record<string, unknown>>;
  wmEntries: readonly string[];
  now: Date;
}

// 【補足】LLM に渡す user メッセージを組み立てる（見出しは中国語）。構成:
//   ## 当前日期（現在の日付）: YYYY-MM-DD   ← 相対日付を絶対日付に変換させるため
//   ## 当前 LTM（长期记忆）: JSON（空なら「空、全く新しいユーザー」）
//   ## 当前 STM（短期记忆）: [{id:"stm_12", content, status, event_date?, expires?}, ...]（空なら「空」）
//      id を "stm_<行ID>" 形式で見せるのは、LLM が update/remove でこの ID を指定するため
//   ## 本次通话结束时的 Working Memory（今回の通話終了時の WM）: 箇条書き
//   最後に「以上の情報に基づき LTM/STM patch を JSON 形式で出力してください」
export function formatUpdaterInput(input: UpdaterInput): string {
  const profile: Record<string, string | string[] | null> = {};
  for (const field of UPDATER_FIELD_ORDER)
    profile[field] =
      field === 'name'
        ? (input.ltmValues[field]?.[0] ?? null)
        : (input.ltmValues[field] ?? []);
  const parts = [`## 当前日期\n${formatTimestamp(input.now).slice(0, 10)}`];
  parts.push(
    Object.values(profile).some((value) =>
      Array.isArray(value) ? value.length > 0 : Boolean(value),
    )
      ? `## 当前 LTM（长期记忆）\n\`\`\`json\n${JSON.stringify(profile, null, 2)}\n\`\`\``
      : '## 当前 LTM（长期记忆）\n（空，用户是全新用户）',
  );
  const items = input.stmRows.map((row) => ({
    id: `stm_${Number(row['id'])}`,
    content: String(row['content'] ?? ''),
    status: String(row['status'] ?? 'ongoing'),
    ...(row['event_date'] ? { event_date: String(row['event_date']) } : {}),
    ...(row['expires_at'] ? { expires: String(row['expires_at']) } : {}),
  }));
  parts.push(
    items.length
      ? `## 当前 STM（短期记忆）\n\`\`\`json\n${JSON.stringify(items, null, 2)}\n\`\`\``
      : '## 当前 STM（短期记忆）\n（空）',
  );
  const entries = input.wmEntries.map((entry) => entry.trim()).filter(Boolean);
  parts.push(
    entries.length
      ? `## 本次通话结束时的 Working Memory\n${entries.map((entry) => `- ${entry}`).join('\n')}`
      : '## 本次通话结束时的 Working Memory\n（空）',
  );
  parts.push('\n请根据以上信息输出 LTM/STM patch（JSON格式）。');
  return parts.join('\n\n');
}

// 【補足】LLM の返答から JSON オブジェクトを取り出す。指示しても余計な文や ```json フェンスが付くことがあるため、
// 次の候補を順に JSON.parse し、最初にオブジェクトとして解析できたものを返す:
// 1. 返答全体  2. ```json ... ``` フェンスの中身  3. 最初の '{' から最後の '}' まで
// どれも駄目なら undefined（呼び出し側で 'failed' 扱い）。
export function parsePatch(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const raw = text.trim();
  const fenced = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/u.exec(raw)?.[1];
  for (const candidate of [
    raw,
    fenced,
    raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1),
  ]) {
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      /* Try the next measured model reply format. */
      /* （訳）実測で見られたモデル返答の次の形式を試す。 */
    }
  }
  return undefined;
}

// 【補足】patch に実質的な変更が 1 つも無いか（ltm_patch の set/add/remove と stm_patch の各値がすべて空）。
// 空なら DB に触らず 'empty' として記録する。
export function isEmptyPatch(patch: Record<string, unknown>): boolean {
  const nonempty = (value: unknown): boolean =>
    Array.isArray(value) ? value.length > 0 : Boolean(value);
  const ltm = patch['ltm_patch'];
  if (isRecord(ltm)) {
    for (const key of ['set', 'add', 'remove']) {
      const block = ltm[key];
      if (isRecord(block) && Object.values(block).some(nonempty)) return false;
    }
  }
  const stm = patch['stm_patch'];
  return !(isRecord(stm) && Object.values(stm).some(nonempty));
}

// 【補足】LLM が出した日付を 'YYYY-MM-DD' に正規化する。'YYYY-MM' だけなら月末日を補う
// （「9 月中」のような予定を月末まで有効にするため）。存在しない日付・形式違いは null。
// new Date(Date.UTC(year, month, 0)) は「month 月の 0 日 = 前月末日」になる JavaScript の慣用句で、
// month は 0 始まりなので、ここでは 1 始まりの month の月末日が得られる。
export function normalizeDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/u.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12 || year < 1) return null;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = match[3] === undefined ? maxDay : Number(match[3]);
  return day >= 1 && day <= maxDay
    ? `${match[1]}-${match[2]}-${String(day).padStart(2, '0')}`
    : null;
}

// 【補足】applyPatch() の適用結果の集計（updater_log に JSON で保存され、contents.ts の last_consolidation で見える）。
// removeMissed: 削除対象の LTM 値が見つからなかった数、unknownIds: 存在しない/無効な STM ID の数、
// staleText: 日付だけ変えて本文（括弧内の日付）を更新しなかった数、envDropped: 保存しなかった env 操作の数。
export interface ApplyReport {
  ltm: { set: number; added: number; removed: number; removeMissed: number };
  stm: {
    added: number;
    updated: number;
    removed: number;
    unknownIds: number;
    staleText: number;
  };
  envDropped: number;
  unknownFields: string[];
  rejected: string[];
}

// 【補足】LLM の patch を DB に適用する（トランザクションは呼び出し側 consolidateSnapshot() が張る）。
// LLM の出力は信頼できないので、1 件ずつ検証し、不正なものは rejected 等に数えて飛ばす（全体は止めない）。
// LTM（ltm_patch）:
//   1. set: 単一値フィールド（name）だけ受け付け、既存を消して入れ替え
//   2. remove: フィールド + 完全一致の内容で削除
//   3. add: 追加（同じ内容が既にあれば更新日時だけ更新）
//   remove を add より先に行うので「古い値を消して新しい値を足す」置換が成立する
// STM（stm_patch）:
//   1. remove: "stm_<ID>" を解析して active=0 にする（論理削除）
//   2. update: 有効な ID の content / status / event_date / expires を部分更新。列名は固定のリストからしか
//      組み立てないので、動的 SQL でもインジェクションの心配はない
//   3. add: 新規追加（同じ内容・同じ日なら上書きして再有効化）
//   4. env_add / env_remove: このバージョンでは保存しない（件数を envDropped としてログに出すだけ）。
//      【補足】視覚観察（stm_env）は observer.ts が直接書くため、ここでは扱わない設計と思われる【推測】
export function applyPatch(
  database: DatabaseSync,
  patch: Record<string, unknown>,
  sessionId: string,
  now = new Date(),
  log: MemoryLogger = () => {},
): ApplyReport {
  const report: ApplyReport = {
    ltm: { set: 0, added: 0, removed: 0, removeMissed: 0 },
    stm: { added: 0, updated: 0, removed: 0, unknownIds: 0, staleText: 0 },
    envDropped: 0,
    unknownFields: [],
    rejected: [],
  };
  const today = formatTimestamp(now).slice(0, 10);
  // 【補足】ltm_patch の set/add/remove ブロック（{フィールド: 値 or 値の配列}）を [フィールド, 値の配列] のリストに正規化する。
  // 未知のフィールドは unknownFields に記録して捨て、文字列以外・空文字の値も捨てる。
  const values = (block: unknown): Array<[string, string[]]> => {
    if (!isRecord(block)) return [];
    const result: Array<[string, string[]]> = [];
    for (const [field, raw] of Object.entries(block)) {
      if (!(UPDATER_FIELD_ORDER as readonly string[]).includes(field)) {
        report.unknownFields.push(field);
        continue;
      }
      const input: unknown[] =
        typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
      const entries = input
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean);
      if (entries.length) result.push([field, entries]);
    }
    return result;
  };
  const ltm = patch['ltm_patch'];
  if (isRecord(ltm)) {
    for (const [field, entries] of values(ltm['set'])) {
      if (field !== 'name') {
        report.rejected.push(`set on multi-valued field ${field}`);
        continue;
      }
      database.prepare('DELETE FROM ltm_entries WHERE field = ?').run(field);
      database
        .prepare(
          'INSERT INTO ltm_entries(field, content, created_at, updated_at, src_session) VALUES(?, ?, ?, ?, ?)',
        )
        .run(field, entries[0] ?? '', today, today, sessionId);
      report.ltm.set++;
    }
    for (const [field, entries] of values(ltm['remove'])) {
      for (const content of entries) {
        const changes = Number(
          database
            .prepare('DELETE FROM ltm_entries WHERE field = ? AND content = ?')
            .run(field, content).changes,
        );
        if (changes) report.ltm.removed += changes;
        else report.ltm.removeMissed++;
      }
    }
    for (const [field, entries] of values(ltm['add'])) {
      for (const content of entries) {
        database
          .prepare(
            'INSERT INTO ltm_entries(field, content, created_at, updated_at, src_session) VALUES(?, ?, ?, ?, ?) ON CONFLICT(field, content) DO UPDATE SET updated_at = excluded.updated_at, src_session = excluded.src_session',
          )
          .run(field, content, today, today, sessionId);
        report.ltm.added++;
      }
    }
  } else if (ltm) report.rejected.push('ltm_patch is not an object');
  const parseId = (value: unknown) =>
    typeof value === 'string' && /^stm_\d+$/u.test(value.trim())
      ? Number(value.trim().slice(4))
      : undefined;
  const stm = patch['stm_patch'];
  if (isRecord(stm)) {
    if (Array.isArray(stm['remove'])) {
      for (const value of stm['remove'] as unknown[]) {
        const id = parseId(value);
        if (id === undefined) {
          report.stm.unknownIds++;
          continue;
        }
        const changes = Number(
          database
            .prepare(
              'UPDATE stm_items SET active = 0, expired_at = ? WHERE id = ? AND active = 1',
            )
            .run(today, id).changes,
        );
        if (changes) report.stm.removed += changes;
        else report.stm.unknownIds++;
      }
    }
    if (Array.isArray(stm['update'])) {
      for (const item of stm['update'] as unknown[]) {
        if (!isRecord(item)) {
          report.rejected.push('update entry is not an object');
          continue;
        }
        const id = parseId(item['id']);
        if (
          id === undefined ||
          !database
            .prepare('SELECT id FROM stm_items WHERE id = ? AND active = 1')
            .get(id)
        ) {
          report.stm.unknownIds++;
          continue;
        }
        const fields = item['fields'];
        if (!isRecord(fields)) {
          report.rejected.push('update has no fields');
          continue;
        }
        const assignments: string[] = [];
        const params: SQLInputValue[] = [];
        if (typeof fields['content'] === 'string' && fields['content'].trim()) {
          assignments.push('content = ?');
          params.push(fields['content'].trim());
        }
        if (fields['status'] !== undefined) {
          if (
            fields['status'] === 'ongoing' ||
            fields['status'] === 'upcoming'
          ) {
            assignments.push('status = ?');
            params.push(fields['status']);
          } else report.rejected.push('unknown STM status');
        }
        let movedDate = false;
        for (const [key, column] of [
          ['event_date', 'event_date'],
          ['expires', 'expires_at'],
        ] as const) {
          if (Object.hasOwn(fields, key)) {
            assignments.push(`${column} = ?`);
            params.push(normalizeDate(fields[key]));
            movedDate = true;
          }
        }
        // 【補足】プロンプトでは「日付を動かすときは content の括弧内の日付も書き換えよ」と指示しているが、
        // 守られなかった場合を数えてログに出す（本文が古い日付のままになるため）。
        if (movedDate && fields['content'] == null) report.stm.staleText++;
        if (!assignments.length) {
          report.rejected.push('update changed nothing');
          continue;
        }
        report.stm.updated += Number(
          database
            .prepare(
              `UPDATE stm_items SET ${assignments.join(', ')} WHERE id = ?`,
            )
            .run(...params, id).changes,
        );
      }
    }
    if (Array.isArray(stm['add'])) {
      for (const item of stm['add'] as unknown[]) {
        if (
          !isRecord(item) ||
          typeof item['content'] !== 'string' ||
          !item['content'].trim()
        ) {
          report.rejected.push('add entry has no content');
          continue;
        }
        const status = item['status'] ?? 'ongoing';
        if (status !== 'ongoing' && status !== 'upcoming') {
          report.rejected.push('unknown STM status');
          continue;
        }
        database
          .prepare(
            'INSERT INTO stm_items(content, status, created_at, created_ts, event_date, expires_at, src_session, active) VALUES(?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(content, created_at) DO UPDATE SET status = excluded.status, event_date = excluded.event_date, expires_at = excluded.expires_at, active = 1, expired_at = NULL',
          )
          .run(
            item['content'].trim(),
            status,
            today,
            Math.floor(now.getTime() / 1000),
            normalizeDate(item['event_date']),
            normalizeDate(item['expires']),
            sessionId,
          );
        report.stm.added++;
      }
    }
    report.envDropped =
      (Array.isArray(stm['env_add']) ? stm['env_add'].length : 0) +
      (Array.isArray(stm['env_remove']) ? stm['env_remove'].length : 0);
  } else if (stm) report.rejected.push('stm_patch is not an object');
  if (report.envDropped)
    log('memory.updater.env_dropped', { count: report.envDropped });
  if (report.unknownFields.length)
    log('memory.updater.unknown_field', { count: report.unknownFields.length });
  if (report.rejected.length)
    log('memory.updater.bad_operation', { count: report.rejected.length });
  if (report.ltm.removeMissed)
    log('memory.updater.ltm_remove_miss', { count: report.ltm.removeMissed });
  if (report.stm.unknownIds)
    log('memory.updater.stm_id_unknown', { count: report.stm.unknownIds });
  if (report.stm.staleText)
    log('memory.updater.stale_text', { count: report.stm.staleText });
  return report;
}

// 【補足】UpdaterClient の生成オプション。fetch / transport はテスト用の差し込み口（transport があれば HTTP を使わない）。
export interface UpdaterClientOptions {
  config: MemoryConfig['updater'];
  connection: MemoryConnection;
  log?: MemoryLogger;
  fetch?: typeof fetch;
  transport?: (
    prompt: string,
    message: string,
    signal?: AbortSignal,
  ) => Promise<string>;
}

// 【補足】記憶統合用の LLM クライアント。MemorySession（session.ts）が生成し、スナップショット経由でキューへ渡る。
// 接続先は resolveCompletionConnection()（completion.ts）で決まる（updater.baseUrl 未設定なら Realtime と共用）。
export class UpdaterClient {
  readonly model: string;
  private readonly connection: MemoryConnection;
  constructor(private readonly options: UpdaterClientOptions) {
    this.model = options.config.model;
    this.connection = resolveCompletionConnection(
      options.connection,
      options.config,
    );
  }
  get available(): boolean {
    return (
      this.options.config.enabled &&
      Boolean(
        this.options.transport ||
          (this.connection.apiKey && this.connection.baseUrl),
      )
    );
  }
  get unavailableReason(): string {
    if (!this.options.config.enabled) return 'memory.updater.enabled is false';
    if (!this.options.transport && !this.connection.apiKey)
      return 'no API key for the updater endpoint';
    if (!this.options.transport && !this.connection.baseUrl)
      return 'no updater baseUrl resolved';
    return '';
  }
  // 【補足】LLM を 1 回呼んで patch を得る。WM が空・利用不可なら呼ばない。WM は maxWmEntries（既定 64）件までに切り詰める。
  // system = UPDATER_PROMPT（prompts.ts）、user = formatUpdaterInput() の出力。
  // 失敗・中断・解析不能なら undefined（例外は投げず、ログには例外名と HTTP ステータスだけを残す）。
  async consolidate(
    input: UpdaterInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.available || !input.wmEntries.length) return undefined;
    const started = Date.now();
    const message = formatUpdaterInput({
      ...input,
      wmEntries: input.wmEntries.slice(0, this.options.config.maxWmEntries),
    });
    try {
      const reply = this.options.transport
        ? await this.options.transport(UPDATER_PROMPT, message, signal)
        : await complete(
            this.connection,
            {
              model: this.model,
              temperature: this.options.config.temperature,
              max_tokens: this.options.config.maxTokens,
              messages: [
                { role: 'system', content: UPDATER_PROMPT },
                { role: 'user', content: message },
              ],
            },
            this.options.config.timeoutMs,
            signal,
            this.options.fetch,
          );
      if (signal?.aborted) return undefined;
      const patch = parsePatch(reply);
      this.options.log?.(
        patch ? 'memory.updater.latency' : 'memory.updater.unparsable',
        { ms: Date.now() - started },
      );
      return patch;
    } catch (error) {
      this.options.log?.(
        'memory.updater.failed',
        completionFailureDetails(error),
      );
      return undefined;
    }
  }
}

// 【補足】統合 1 回分に必要な情報（session.ts の consolidationSnapshot() が作る）。
// セッションが閉じた後に非同期で処理されるため、必要なものをすべてここに閉じ込めておく。
export interface ConsolidationSnapshot {
  libraryId: string;
  sessionId: string;
  wmSeq: number;
  wmEntries: readonly string[];
  database: DatabaseSync;
  config: MemoryConfig;
  client: UpdaterClient;
  log?: MemoryLogger;
}

// 【補足】統合処理の本体。手順:
// 1. 監査 ID「<sessionId>#wm_<版番号>」で updater_log を引き、同じ WM で既に applied/empty なら何もせずその結果を返す
//    （同じセッションの再接続や再試行で、同じ記憶が二重に追加されるのを防ぐ冪等性チェック）
// 2. WM が空・LLM 利用不可なら skipped として記録
// 3. 現在の LTM（フィールドごとに新しい順、上限件数まで）と有効な STM を読み、LLM に統合させる
// 4. 中断されたら failed（記録しない）。patch が得られなければ failed、空なら empty を記録
// 5. patch を適用し、監査記録とともに 1 トランザクションでコミット（途中の例外は ROLLBACK して再送出）
// record() は updater_log への UPSERT ヘルパーで、同じ監査 ID への再試行では attempts を +1 する。
export async function consolidateSnapshot(
  snapshot: ConsolidationSnapshot,
  signal?: AbortSignal,
): Promise<ConsolidationStatus> {
  const { database, sessionId, wmSeq, config, client } = snapshot;
  const entries = [...snapshot.wmEntries];
  const auditId = `${sessionId}#wm_${wmSeq}`;
  const previous = database
    .prepare('SELECT status, wm_json FROM updater_log WHERE session_id = ?')
    .get(auditId);
  if (
    previous &&
    ['applied', 'empty'].includes(String(previous['status'])) &&
    JSON.stringify(parseEntries(previous['wm_json'])) ===
      JSON.stringify(entries)
  )
    return previous['status'] as ConsolidationStatus;
  const now = new Date();
  const record = (
    status: ConsolidationStatus,
    patch?: Record<string, unknown>,
    report?: ApplyReport,
    detail?: string,
  ) => {
    database
      .prepare(
        'INSERT INTO updater_log(session_id, created_at, status, attempts, model, wm_json, patch_json, report_json, detail) VALUES(?, ?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET created_at = excluded.created_at, status = excluded.status, attempts = updater_log.attempts + 1, model = excluded.model, wm_json = excluded.wm_json, patch_json = excluded.patch_json, report_json = excluded.report_json, detail = excluded.detail',
      )
      .run(
        auditId,
        formatTimestamp(now),
        status,
        client.model,
        JSON.stringify(entries),
        patch ? JSON.stringify(patch) : null,
        report ? JSON.stringify(report) : null,
        detail ?? null,
      );
    return status;
  };
  if (!entries.length)
    return record('skipped', undefined, undefined, 'working memory is empty');
  if (!client.available)
    return record('skipped', undefined, undefined, client.unavailableReason);
  const ltmValues: Record<string, string[]> = {};
  for (const field of UPDATER_FIELD_ORDER) {
    ltmValues[field] = database
      .prepare(
        'SELECT content FROM ltm_entries WHERE field = ? ORDER BY updated_at DESC, id DESC LIMIT ?',
      )
      .all(field, field === 'name' ? 1 : config.preload.ltmMaxPerField)
      .map((row) => String(row['content']));
  }
  const stmRows = database
    .prepare(
      'SELECT id, content, status, event_date, expires_at FROM stm_items WHERE active = 1 ORDER BY created_ts, id',
    )
    .all();
  const patch = await client.consolidate(
    { ltmValues, stmRows, wmEntries: entries, now },
    signal,
  );
  if (signal?.aborted) return 'failed';
  if (!patch) return record('failed', undefined, undefined, 'no usable patch');
  if (isEmptyPatch(patch)) return record('empty', patch);
  database.exec('BEGIN IMMEDIATE');
  try {
    const report = applyPatch(database, patch, sessionId, now, snapshot.log);
    record('applied', patch, report);
    database.exec('COMMIT');
    snapshot.log?.('memory.updater.applied', {
      libraryId: snapshot.libraryId,
      sessionId,
      wmSeq,
    });
    return 'applied';
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

// 【補足】キューに渡せるセッションの最小インターフェース（テストで MemorySession 全体を作らずに済むように）。
export interface ConsolidatableMemorySession {
  consolidationSnapshot(): ConsolidationSnapshot;
}

// 【補足】記憶統合のキュー（MemoryService が 1 つ持つ）。
// - tails: ライブラリ ID → そのライブラリで最後に積まれた統合の Promise。新しい統合はこれに then で繋ぐので、
//   同じライブラリの統合は 1 つずつ順番に実行される（同じ DB の LTM/STM を同時に書き換えて競合しないため）。
//   別ライブラリ同士は並行して走る
// - pending: 「ライブラリ + セッション + WM 版」→ 実行中の Promise。同じものの重複投入には既存の Promise を返す
// - controller: close() で中断するための AbortController（LLM 呼び出しも中断される）
export class MemoryConsolidationQueue {
  private readonly tails = new Map<string, Promise<ConsolidationStatus>>();
  private readonly pending = new Map<string, Promise<ConsolidationStatus>>();
  private readonly controller = new AbortController();

  submit(session: ConsolidatableMemorySession): Promise<ConsolidationStatus> {
    const snapshot = session.consolidationSnapshot();
    if (this.controller.signal.aborted) return Promise.resolve('skipped');
    const key = JSON.stringify([
      snapshot.libraryId,
      snapshot.sessionId,
      snapshot.wmSeq,
    ]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const before =
      this.tails.get(snapshot.libraryId) ?? Promise.resolve('skipped' as const);
    const run = before.then(async () => {
      if (this.controller.signal.aborted) return 'skipped' as const;
      try {
        return await consolidateSnapshot(snapshot, this.controller.signal);
      } catch (error) {
        snapshot.log?.('memory.updater.failed', {
          kind: error instanceof Error ? error.name : 'unknown',
        });
        return 'failed' as const;
      }
    });
    this.pending.set(key, run);
    this.tails.set(snapshot.libraryId, run);
    // 【補足】完了後に Map から自分を取り除く。後から別の統合が積まれて値が置き換わっていれば消さない。
    // `void` は「この Promise は待たない」ことを明示する（未処理 Promise の lint 警告を避ける）。
    void run.finally(() => {
      if (this.pending.get(key) === run) this.pending.delete(key);
      if (this.tails.get(snapshot.libraryId) === run)
        this.tails.delete(snapshot.libraryId);
    });
    return run;
  }

  // 【補足】実行中の統合がすべて終わるのを最大 timeoutMs 待つ（service.ts の終了処理から）。終われば true。
  async drain(timeoutMs: number): Promise<boolean> {
    if (!this.pending.size) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      Promise.all([...this.pending.values()]).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      }),
    ]);
    if (timer) clearTimeout(timer);
    return done;
  }

  close(): void {
    this.controller.abort();
  }
}
