/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import {
  SessionService,
  type SessionServiceOptions,
} from './sessionService.js';
import type { ChatRecord } from './chatRecordingService.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { projectUserTranscriptForDisplay } from '../utils/transcript-records.js';

// 【補足】このファイルの役割: 過去のチャットセッションを読み込み、LLM を使わず機械的に
// 「軽量化（slim）」したテキストブロックに変換して、現在の会話に参照資料として注入できるようにする。
// 主な呼び出し元: packages/cli/src/ui/hooks/atCommandProcessor.ts（ユーザーが `@` で
// 過去セッションを参照したときに resolve() を呼ぶ）。
// トークン予算（既定 8000）に収まるよう新しい発言から逆順に残し、古いものから切り捨てる。

/** Default token budget for an injected slimmed session reference. （注入する軽量化セッション参照の既定トークン予算。） */
export const SESSION_REF_TOKEN_BUDGET = 8000;

// 【補足】resolve() の成功時の戻り値。text が実際に注入される本文、meta は UI 表示などに使う付帯情報。
export interface SlimmedSessionReference {
  /** Labeled, budget-trimmed block ready to inject as a text part. （ラベル付きで予算内に切り詰められた、テキストパートとしてそのまま注入できるブロック。） */
  text: string;
  meta: {
    sessionId: string;
    title: string;
    messageCount: number;
    approxTokens: number;
  };
  /** True when older turns were dropped to fit the budget. （予算に収めるために古いターンを削った場合 true。） */
  truncated: boolean;
}

// 【補足】以下 3 つは @google/genai の Part や systemPayload から必要なプロパティだけを
// 読むための最小限の型。as でキャストして安全にオプショナルアクセスする目的。
interface FunctionResponsePart {
  functionResponse?: { name?: string };
}

interface ThoughtPart {
  thought?: boolean;
}

interface CustomTitlePayload {
  customTitle?: string;
}

/**
 * Loads a prior chat session and turns it into a deterministically slimmed,
 * read-only text block suitable for injecting into the current context as
 * reference material. No model/LLM call is made — slimming is purely
 * mechanical.
 *
 * Slimming rules:
 * - user / assistant visible text is kept (thoughts dropped), including the
 *   preamble on an assistant turn that also calls a tool;
 * - each tool call collapses to a single line `[tool: <name> — <status>]`
 *   (never the tool result body), derived from the response side;
 * - the joined transcript is tail-retained to a fixed token budget, dropping
 *   the oldest turns first but always keeping at least the newest line.
 *
 * 日本語
 * 過去のチャットセッションを読み込み、決定的（deterministic）に軽量化した読み取り専用の
 * テキストブロックに変換する。現在のコンテキストへ参照資料として注入するのに適した形になる。
 * モデル/LLM の呼び出しは一切行わず、軽量化は純粋に機械的な処理である。
 *
 * 軽量化のルール:
 * - ユーザー/アシスタントの可視テキストは残す（思考 thought は捨てる）。ツールも呼び出す
 *   アシスタントターンの前置きテキストも含む。
 * - 各ツール呼び出しは 1 行 `[tool: <名前> — <状態>]` に縮約する（ツール結果の本文は決して
 *   含めない）。この行は応答側（functionResponse）から生成する。
 * - 連結したトランスクリプトは固定のトークン予算まで末尾側を残す。古いターンから捨てるが、
 *   最新の 1 行は必ず残す。
 */
export class SessionReferenceService {
  private readonly sessionService: SessionService;

  // 【補足】cwd（プロジェクトルート）単位で SessionService を生成する。options の有無で
  // コンストラクタ呼び出しを分けているのは、undefined を明示的に渡さないため【推測】。
  constructor(cwd: string, options?: SessionServiceOptions) {
    this.sessionService =
      options !== undefined
        ? new SessionService(cwd, options)
        : new SessionService(cwd);
  }

  // Indirection kept as an instance method so tests can stub it.
  // テストでスタブ（stub）に差し替えられるよう、インスタンスメソッドとして間接層を残している。
  protected loadSession(sessionId: string) {
    return this.sessionService.loadSession(sessionId);
  }

  // 【補足】セッション ID を受け取り、軽量化した参照ブロックを返す。セッションが見つからなければ
  // `{ notFound: true }`。戻り値はユニオン型なので、呼び出し側は `'notFound' in result` 等で判別する。
  // 処理の流れ:
  // 1. セッションを読み込み、レコードを表示用の行に変換（recordsToLines）。
  // 2. タイトル（指定 > カスタムタイトル > 最初のユーザー発言 > セッション ID）でヘッダーを作る。
  // 3. 行ごとのトークン数を見積もり、最新行から逆順に予算内で残す範囲を決める。
  // 4. 削った場合は `[earlier turns omitted]` を先頭に付けて本文を組み立てる。
  async resolve(
    sessionId: string,
    opts: { budgetTokens?: number; title?: string } = {},
  ): Promise<SlimmedSessionReference | { notFound: true }> {
    const resumed = await this.loadSession(sessionId);
    if (!resumed) return { notFound: true };

    const records = resumed.conversation.messages ?? [];
    const lines = this.recordsToLines(records);
    const budget = opts.budgetTokens ?? SESSION_REF_TOKEN_BUDGET;

    const title = opts.title ?? this.deriveTitle(records) ?? sessionId;
    const header = `--- Referenced session "${title}" (slimmed, read-only) ---`;
    const headerCost = this.estimate([header]);

    // Single-pass tail-retention: estimate each line once, then accumulate
    // from the newest line backward until the budget is reached. Avoids the
    // O(N²) cost of re-joining and re-scanning all remaining lines per
    // dropped line (which dominated resolve() time for long sessions).
    // 1 パスでの末尾保持: 各行のトークン数を 1 回だけ見積もり、最新の行から逆向きに予算に
    // 達するまで積算する。行を 1 つ捨てるたびに残り全行を連結・再走査する O(N²) のコスト
    // （長いセッションでは resolve() の処理時間の大半を占めていた）を避ける。
    // 【補足】行ごとの見積もりの合計は、連結後の見積もりと厳密には一致しない近似値。
    const perLine = lines.map((l) => this.estimate([l]));
    let total = headerCost;
    let start = lines.length;
    while (start > 0 && total + perLine[start - 1] <= budget) {
      total += perLine[start - 1];
      start--;
    }
    // Always keep at least the newest line so an over-budget final turn
    // still yields content (rather than collapsing to just the marker).
    // 最新の 1 行は必ず残す。最後のターンだけで予算を超えていても、マーカーだけに
    // 潰れずに内容が得られるようにするため。
    if (start === lines.length && lines.length > 0) {
      start = lines.length - 1;
    }
    const kept = lines.slice(start);
    const truncated = start > 0;
    const overhead = truncated
      ? headerCost + this.estimate(['[earlier turns omitted]'])
      : headerCost;

    const body =
      (truncated ? '[earlier turns omitted]\n' : '') + kept.join('\n');
    const text =
      body.trim().length === 0
        ? `${header}\n(no textual content)`
        : `${header}\n${body}`;

    return {
      text,
      meta: {
        sessionId,
        title,
        messageCount: records.length,
        approxTokens: this.estimate(kept) + overhead,
      },
      truncated,
    };
  }

  // 【補足】行の配列を 1 つのユーザーメッセージとみなしてトークン数を見積もる
  // （tokenEstimation.ts の estimateContentTokens を利用。実際のトークナイザは呼ばない概算）。
  private estimate(lines: string[]): number {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: lines.join('\n') }] },
    ];
    return estimateContentTokens(contents);
  }

  private recordsToLines(records: ChatRecord[]): string[] {
    const out: string[] = [];
    for (const rec of records) {
      // User / assistant visible text. An assistant turn that also calls tools
      // is a SINGLE record carrying both the text and the functionCall parts,
      // so we must emit its text here rather than short-circuiting on the tool
      // parts (which would silently drop the assistant's reasoning).
      // ユーザー/アシスタントの可視テキスト。ツールも呼び出すアシスタントターンは、テキストと
      // functionCall パートの両方を持つ「1 つの」レコードである。そのためツールパートを理由に
      // 処理を打ち切らず、ここでテキストを出力しなければならない（打ち切るとアシスタントの
      // 説明文が黙って消えてしまう）。
      if (rec.type === 'user') {
        const text = this.visibleUserText(rec);
        if (text) out.push(`User: ${text}`);
      } else if (rec.type === 'assistant') {
        const text = this.visibleText(rec.message);
        if (text) out.push(`Assistant: ${text}`);
      }

      // Tool summaries: derived ONLY from the response side (functionResponse),
      // which carries the accurate status via `toolCallResult`. The call side
      // (functionCall on the assistant record) is intentionally NOT summarized
      // to avoid a duplicate, always-"ok" line. Never includes result bodies.
      // ツール要約: 応答側（functionResponse）からのみ生成する。応答側は `toolCallResult` で
      // 正確な状態を持っているため。呼び出し側（アシスタントレコード上の functionCall）は、
      // 常に "ok" になる重複行を避けるため意図的に要約しない。結果本文は決して含めない。
      // 【補足】状態の決定: error があれば 'error'、status が 'success' なら 'ok'、
      // それ以外は status の値そのまま（無ければ 'ok'）。
      for (const name of this.functionResponseNames(rec.message)) {
        const raw = rec.toolCallResult?.status;
        const status = rec.toolCallResult?.error
          ? 'error'
          : raw === 'success'
            ? 'ok'
            : (raw ?? 'ok');
        out.push(`[tool: ${name} — ${status}]`);
      }
      // system records contribute nothing
      // システムレコードは何も出力しない
    }
    return out;
  }

  private visibleText(message?: Content): string {
    return this.visibleTextParts(message?.parts ?? []);
  }

  // 【補足】ユーザーレコードの表示用テキスト。projectUserTranscriptForDisplay が displayText
  // （UI に見せるための表示用テキスト）を持っていればそれを優先し、無ければパートから組み立てる。
  private visibleUserText(record: ChatRecord): string {
    const projection = projectUserTranscriptForDisplay(record);
    if (projection.displayText !== undefined) {
      return projection.displayText.trim();
    }
    return this.visibleTextParts(projection.parts);
  }

  // 【補足】思考（thought）パートとテキストの無いパートを除き、テキストを連結して返す。
  private visibleTextParts(parts: readonly Part[]): string {
    return parts
      .filter((p: Part) => !(p as ThoughtPart).thought && p.text)
      .map((p: Part) => p.text)
      .join('')
      .trim();
  }

  private static readonly TITLE_MAX_LENGTH = 80;

  private deriveTitle(records: ChatRecord[]): string | undefined {
    // Prefer the user's explicitly set session title (custom_title system
    // record) over the first user message, so a renamed session shows its
    // chosen name rather than the original prompt. Last-write-wins: each
    // rename appends a new record, so the last one is the current title.
    // 最初のユーザーメッセージよりも、ユーザーが明示的に設定したセッションタイトル
    // （custom_title システムレコード）を優先する。名前を変更したセッションが、元のプロンプト
    // ではなく選ばれた名前で表示されるようにするため。後勝ち（last-write-wins）: 名前変更の
    // たびに新しいレコードが追記されるので、最後のものが現在のタイトルとなる。
    // 【補足】カスタムタイトルが無ければ、最初の非空ユーザー発言の 1 行目を使う（80 文字を超える場合は
    // 77 文字 + '...' に切り詰める）。
    let customTitle: string | undefined;
    for (const rec of records) {
      if (rec.type === 'system' && rec.subtype === 'custom_title') {
        const payload = rec.systemPayload as CustomTitlePayload | undefined;
        if (payload?.customTitle) customTitle = payload.customTitle;
      }
    }
    if (customTitle) return customTitle;
    for (const rec of records) {
      if (rec.type !== 'user') continue;
      const text = this.visibleUserText(rec);
      if (!text) continue;
      const firstLine = text.split('\n')[0].trim();
      if (firstLine.length === 0) continue;
      return firstLine.length > SessionReferenceService.TITLE_MAX_LENGTH
        ? firstLine.slice(0, SessionReferenceService.TITLE_MAX_LENGTH - 3) +
            '...'
        : firstLine;
    }
    return undefined;
  }

  /** Names of every `functionResponse` part in a record (parallel tool calls
   * each yield their own line; a single tool call yields one).
   * （レコード内のすべての `functionResponse` パートの名前。並列ツール呼び出しはそれぞれ
   * 1 行ずつ、単一のツール呼び出しなら 1 行になる。）
   * 【補足】`(name): name is string => ...` は filter に型ガードを渡す書き方で、結果の配列型を
   * `(string | undefined)[]` から `string[]` に絞り込める。 */
  private functionResponseNames(message?: Content): string[] {
    if (!message?.parts) return [];
    return message.parts
      .map((p: Part) => (p as FunctionResponsePart).functionResponse?.name)
      .filter(
        (name): name is string => typeof name === 'string' && name.length > 0,
      );
  }
}
