/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { MemoryConfig, MemoryConnection, MemoryLogger } from './config.js';
import {
  complete,
  completionFailureDetails,
  resolveCompletionConnection,
} from './completion.js';
import { OBSERVER_PROMPT } from './prompts.js';
import { formatTimestamp } from './recorder.js';
import { indexText } from './tokenize.js';

// 【補足】このファイルの役割: 「視覚観察（observer）」機能。会話中に画面またはカメラの画像を定期的に
// 視覚対応 LLM（既定 qwen3.7-plus）へ送り、「いま何が見えるか」を中国語 1 文で記述させ、
// stm_env テーブルに環境メモとして保存する。後で omniretrieve ツール（source='env'）で
// 「さっき机の上に何があった？」のような質問に答えるための材料になる。
// - ObserverClient: LLM 呼び出し（memory/session.ts の observeNext() から定期的に呼ばれる）
// - cleanObservation(): LLM の返答を 1 文に整形する
// - recordObservation(): 観察文を DB と全文検索インデックス（env_fts）に保存する
// 既定では無効（config の observer.enabled=false）。UI の「視覚記憶」トグルで有効化される。

export { OBSERVER_PROMPT } from './prompts.js';
// 【補足】観察対象の画像の出どころ。'screen' は画面共有のスクリーンショット、'camera' はカメラ映像。
export type MemoryVisualSource = 'screen' | 'camera';
// 【補足】観察用の 1 フレーム。image は JPEG の Base64 文字列（data URL の接頭辞なし）。
export interface MemoryVisualFrame {
  image: string;
  source: MemoryVisualSource;
}

// 【補足】LLM の返答を「保存できる 1 文」に整える。指示しても前置きや Markdown が混ざることがあるため。
// 1. 文字列でない・空なら ''（保存しない）
// 2. コードフェンス ``` や強調記号 *、見出し #、箇条書き記号を除去
// 3. 最初の空でない行だけを取り、「好的」「以下是」「okay」等の決まり文句の前置きを削る
// 4. 最初の文末記号（。！？!?）までで切る。無ければ末尾に「。」を足す
// 5. maxChars を超えたら切り詰める。末尾 1/4 以内に読点（，、,）があればそこで切ってから「。」を付ける
// 6. 6 文字未満なら意味のある観察ではないとして ''
// 文字数は [...str].length（コードポイント単位）で数える。str.length は UTF-16 単位なので絵文字等で狂うため。
export function cleanObservation(
  text: unknown,
  maxChars = 400,
  log: MemoryLogger = () => {},
): string {
  if (typeof text !== 'string' || !text.trim()) return '';
  const raw = text
    .trim()
    .replace(/```[a-zA-Z]*/gu, ' ')
    .replace(/\*{1,3}|_{2,}|^#{1,6}\s*|^[-*+]\s+/gmu, '');
  let first =
    raw
      .split('\n')
      .map((line) => line.trim().replace(/\s+/gu, ' '))
      .find(Boolean) ?? '';
  first = first
    .replace(
      /^(?:好的|嗯+|收到(?:了)?|以下是|这一帧|这张(?:图|画面)?|更准确的?(?:单句)?描述|okay|ok|sure)[\s，,：:。.、]*/u,
      '',
    )
    .trim();
  if (!first) return '';
  const end = /[。！？!?]/u.exec(first);
  first =
    end?.index !== undefined ? first.slice(0, end.index + 1) : `${first}。`;
  if ([...first].length > maxChars) {
    log('memory.observer.truncated', {
      chars: [...first].length,
      limit: maxChars,
    });
    let window = [...first].slice(0, Math.max(0, maxChars - 1)).join('');
    const pivot = Math.max(
      window.lastIndexOf('，'),
      window.lastIndexOf('、'),
      window.lastIndexOf(','),
    );
    if (pivot > (window.length * 3) / 4) window = window.slice(0, pivot);
    first = `${window.replace(/[，、,]+$/u, '')}。`;
  }
  if ([...first].length < 6) {
    log('memory.observer.empty_reply');
    return '';
  }
  return first;
}

// 【補足】ObserverClient の生成オプション。fetch と transport はテスト用の差し込み口で、
// transport を渡すと HTTP を使わずにその関数がプロンプトとフレームを受け取って返答を返す。
export interface ObserverClientOptions {
  config: MemoryConfig['observer'];
  connection: MemoryConnection;
  log?: MemoryLogger;
  fetch?: typeof fetch;
  transport?: (
    prompt: string,
    frame: MemoryVisualFrame,
    signal?: AbortSignal,
  ) => Promise<string>;
}

// 【補足】視覚観察用の LLM クライアント。MemorySession（session.ts）がセッションごとに 1 つ生成する。
// 接続先は resolveCompletionConnection()（completion.ts）で決まり、observer.baseUrl 未設定なら
// Realtime と同じエンドポイント・API キーを共用する。
export class ObserverClient {
  private readonly connection: MemoryConnection;
  constructor(private readonly options: ObserverClientOptions) {
    this.connection = resolveCompletionConnection(
      options.connection,
      options.config,
    );
  }
  get available(): boolean {
    return Boolean(
      this.options.transport ||
        (this.connection.apiKey && this.connection.baseUrl),
    );
  }
  // 【補足】1 フレームを LLM に送り、整形済みの観察文を返す。失敗・中断・空返答なら undefined。
  // メッセージ構成（OpenAI 互換のマルチモーダル形式）:
  // - system: OBSERVER_PROMPT。画面ソースの場合は「これはスクリーンショットなので、映っている人物や環境を
  //   ユーザーの現実の環境と混同しないこと」という中国語の追加指示を付ける
  // - user: data URL 形式の画像 + 「记录这一帧。」（このフレームを記録して）
  // enable_thinking: false は Qwen の思考（reasoning）モードを切って遅延とトークンを抑える指定。
  // 例外は投げずにログ（memory.observer.failed）だけ残す。観察の失敗で会話を止めないため。
  async observe(
    frame: MemoryVisualFrame,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!this.available || !frame.image || signal?.aborted) return undefined;
    const started = Date.now();
    try {
      const reply = this.options.transport
        ? await this.options.transport(OBSERVER_PROMPT, frame, signal)
        : await complete(
            this.connection,
            {
              model: this.options.config.model,
              temperature: this.options.config.temperature,
              max_tokens: this.options.config.maxTokens,
              enable_thinking: false,
              messages: [
                {
                  role: 'system',
                  content:
                    OBSERVER_PROMPT +
                    (frame.source === 'screen'
                      ? '\n\n当前输入源是用户的屏幕截图，不是摄像头。只记录屏幕中可见的事实，并说明这是屏幕内容；不要将屏幕中的人物或环境当作用户现实中的人物或环境。'
                      : ''),
                },
                {
                  role: 'user',
                  content: [
                    {
                      type: 'image_url',
                      image_url: {
                        url: `data:image/jpeg;base64,${frame.image}`,
                      },
                    },
                    { type: 'text', text: '记录这一帧。' },
                  ],
                },
              ],
            },
            this.options.config.timeoutMs,
            signal,
            this.options.fetch,
          );
      if (signal?.aborted) return undefined;
      const content = cleanObservation(
        reply,
        this.options.config.maxContentChars,
        this.options.log,
      );
      this.options.log?.(
        content ? 'memory.observer.latency' : 'memory.observer.empty_reply',
        { ms: Date.now() - started },
      );
      return content || undefined;
    } catch (error) {
      this.options.log?.(
        'memory.observer.failed',
        completionFailureDetails(error),
      );
      return undefined;
    }
  }
}

// 【補足】観察文を stm_env テーブルに保存し、全文検索インデックス env_fts を更新する。戻り値は行 ID
// （session.ts がこの ID でベクトルを保存する）。空文字なら undefined。
// 手順（BEGIN IMMEDIATE で 1 トランザクションにまとめ、失敗時は ROLLBACK）:
// 1. 同じ文面の行があれば（content は UNIQUE）INSERT ... ON CONFLICT で時刻・セッションを更新し、active=1 に戻す
// 2. 行 ID を取り直す（UPSERT では新規か既存かで ID の取り方が変わるため SELECT で統一）
// 3. env_fts の該当行を削除して、分かち書き済みテキスト（tokenize.ts の indexText()）で入れ直す
// created_at には日付部分（YYYY-MM-DD）だけ、created_ts には Unix 秒を入れる。
export function recordObservation(
  database: DatabaseSync,
  content: string,
  sessionId: string,
  now = new Date(),
  log: MemoryLogger = () => {},
): number | undefined {
  const text = content.trim().replace(/\s+/gu, ' ');
  if (!text) return undefined;
  const existing = database
    .prepare('SELECT id FROM stm_env WHERE content = ?')
    .get(text);
  database.exec('BEGIN IMMEDIATE');
  try {
    database
      .prepare(
        'INSERT INTO stm_env(content, created_at, created_ts, src_session, active, expired_at) VALUES(?, ?, ?, ?, 1, NULL) ON CONFLICT(content) DO UPDATE SET created_at = excluded.created_at, created_ts = excluded.created_ts, src_session = excluded.src_session, active = 1, expired_at = NULL',
      )
      .run(
        text,
        formatTimestamp(now).slice(0, 10),
        Math.floor(now.getTime() / 1000),
        sessionId,
      );
    const row = database
      .prepare('SELECT id FROM stm_env WHERE content = ?')
      .get(text);
    if (!row) throw new Error('Memory observation row missing');
    const id = Number(row['id']);
    database.prepare('DELETE FROM env_fts WHERE env_id = ?').run(id);
    database
      .prepare('INSERT INTO env_fts(index_text, env_id) VALUES(?, ?)')
      .run(indexText(text), id);
    database.exec('COMMIT');
    log(existing ? 'memory.observer.refreshed' : 'memory.observer.recorded', {
      chars: text.length,
    });
    return id;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
