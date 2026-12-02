/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { runSideQuery } from '../utils/sideQuery.js';
import {
  sanitizeAutoMemoryPromptField,
  type ScannedAutoMemoryDocument,
} from './scan.js';

// 【補足】このファイルの役割: 自動メモリ（auto-memory）の想起（recall）時に、
// LLM に「どのメモリファイルが今のユーザーの問い合わせに役立つか」を選ばせる処理。
// メモリ本文は渡さず、ヘッダー（種類・パス・更新時刻・説明・キーワード）だけの一覧（manifest）を
// サイドクエリ（本会話とは別の、構造化 JSON 応答を求める短い LLM 呼び出し: runSideQuery）で送る。
// 呼び出し元: packages/core/src/memory/recall.ts（モデル選択モードの想起処理）。
// 走査結果の型 ScannedAutoMemoryDocument は ./structured-scan.ts（./scan.ts 経由）で定義。

/**
 * System prompt for the selector side-query.
 * （セレクター用サイドクエリのシステムプロンプト。）
 * 【補足】要点: 最大 5 件、確実に役立つものだけ選ぶ。直近に使用中のツールの使い方・スキーマ類の
 * メモリは選ばない（実際のツール定義が正となるため）が、資格情報の場所・既知の落とし穴など
 * スキーマから得られない運用知識は選ぶ、という指示になっている。
 */
const SELECT_MEMORIES_SYSTEM_PROMPT = `You are selecting memories that will be useful to an AI coding assistant as it processes a user's query. You will be given the user's query and a list of available memory files with their filenames and descriptions.

Return a list of filenames for the memories that will clearly be useful to the assistant as it processes the user's query (up to 5). Only include memories that you are certain will be helpful based on their name and description.
- If you are unsure if a memory will be useful in processing the user's query, then do not include it in your list. Be selective and discerning.
- If there are no memories in the list that would clearly be useful, feel free to return an empty list.
- If a list of recently-used tools is provided, do not select memories that are usage reference, API documentation, parameter schemas, field mappings, guessed call formats, or failed-call transcripts for those tools. Live tool definitions are the source of truth. Do still select durable operational context that cannot be obtained from the live schema, such as credentials location, ownership, external escalation paths, known gotchas, warnings, or confirmed workarounds.`;

// 【補足】LLM に返させる JSON の形を指定する JSON Schema。
// { "selected_memories": ["<filePath>", ...] } 以外のプロパティは許可しない。
const RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    selected_memories: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['selected_memories'],
  additionalProperties: false,
};

interface RecallSelectorResponse {
  selected_memories: string[];
}

// 【補足】manifest の最大バイト数（UTF-8）。プロンプト肥大化（トークン消費）を抑える上限。
// `25_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
const MAX_MODEL_MANIFEST_BYTES = 25_000;

/**
 * Format memory headers as a text manifest: one line per file with
 * [type] filePath (ISO-timestamp): description; keywords.
 *
 * Uses the absolute filePath (never relativePath) so docs from the two
 * memory scopes — per-project under `~/.qwen/projects/<hash>/memory/`
 * and user-level under `~/.qwen/memories/` — that happen to share the
 * same relativePath (e.g. `user/role.md` in both) remain individually
 * addressable. Keying by relativePath caused the selector's Map dedupe
 * to silently drop one scope.
 *
 * Selector sees only the compact header, not the body content.
 *
 * 日本語
 * メモリのヘッダーをテキストの一覧（manifest）に整形する。1 ファイル 1 行で
 * `[type] filePath (ISO タイムスタンプ): description; keywords` の形式。
 *
 * 相対パス（relativePath）ではなく必ず絶対パス（filePath）を使う。2 つのメモリスコープ
 * （プロジェクト単位の `~/.qwen/projects/<hash>/memory/` と、ユーザー単位の
 * `~/.qwen/memories/`）に同じ相対パス（例: 両方に `user/role.md`）のドキュメントがあっても
 * 個別に指定できるようにするため。相対パスをキーにしていた頃は、セレクターの Map による
 * 重複排除で片方のスコープが黙って消えてしまっていた。
 *
 * セレクターが見るのはコンパクトなヘッダーだけで、本文は見ない。
 *
 * 【補足】説明は 512 文字、キーワードは先頭 3 件・各 64 文字に切り詰める。
 * sanitizeAutoMemoryPromptField（structured-scan.ts）が NFKC 正規化・制御文字/書式文字の除去・
 * 空白（改行含む）の 1 個への畳み込みを行い、1 文書 = 1 行の形式を崩さないようにする。上限バイトを超える行はスキップ（continue）
 * するので、後続の短い行は入りうる。戻り値の includedDocs は実際に manifest に載せた文書のみ。
 */
function formatMemoryManifest(docs: ScannedAutoMemoryDocument[]): {
  manifest: string;
  includedDocs: ScannedAutoMemoryDocument[];
} {
  const lines: string[] = [];
  const includedDocs: ScannedAutoMemoryDocument[] = [];
  let bytes = 0;

  for (const doc of docs) {
    const tag = `[${doc.type}] `;
    const ts = new Date(doc.mtimeMs).toISOString();
    const description = sanitizeAutoMemoryPromptField(doc.description, 512);
    const keywords = doc.keywords
      .slice(0, 3)
      .map((keyword) => sanitizeAutoMemoryPromptField(keyword, 64))
      .filter(Boolean)
      .join(', ');
    const metadata = [description, keywords ? `keywords: ${keywords}` : '']
      .filter(Boolean)
      .join('; ');
    const line = `- ${tag}${doc.filePath} (${ts})${metadata ? `: ${metadata}` : ''}`;
    const nextBytes = Buffer.byteLength(
      `${lines.length > 0 ? '\n' : ''}${line}`,
    );
    if (bytes + nextBytes > MAX_MODEL_MANIFEST_BYTES) {
      continue;
    }
    lines.push(line);
    includedDocs.push(doc);
    bytes += nextBytes;
  }

  return { manifest: lines.join('\n'), includedDocs };
}

/**
 * 【補足】LLM（サイドクエリ）を使って、query に関連するメモリ文書を最大 limit 件選ぶ。
 * 処理の流れ:
 *   1. 入力が空・limit が 0 以下・クエリが空白のみなら即 [] を返す（LLM を呼ばない）
 *   2. manifest を作り、載せられた文書が 0 件なら []
 *   3. runSideQuery で JSON 応答を得る（validate で件数超過・未知パスを拒否）
 *   4. 返ってきたパスを元の文書オブジェクトに戻し、limit 件に切り詰めて返す
 * recentTools: 直近使用したツール名。プロンプトに添えて、そのツールの使い方メモを除外させる。
 * callerAbortSignal: 呼び出し元からの中断シグナル（AbortSignal）。
 */
export async function selectRelevantAutoMemoryDocumentsByModel(
  config: Config,
  query: string,
  docs: ScannedAutoMemoryDocument[],
  limit: number,
  recentTools: readonly string[] = [],
  callerAbortSignal?: AbortSignal,
): Promise<ScannedAutoMemoryDocument[]> {
  if (docs.length === 0 || limit <= 0 || query.trim().length === 0) {
    return [];
  }

  const { manifest, includedDocs } = formatMemoryManifest(docs);
  if (includedDocs.length === 0) {
    return [];
  }

  // When the assistant is actively using a tool, surfacing that tool's
  // reference docs is noise.  Pass the tool list so the selector can skip them.
  // （アシスタントがあるツールを実際に使っている最中は、そのツールのリファレンス系メモを
  // 出してもノイズになる。ツール一覧を渡してセレクターに除外させる。）
  const toolsSection =
    recentTools.length > 0
      ? `\n\nRecently used tools: ${recentTools.join(', ')}`
      : '';

  const contents: Content[] = [
    {
      role: 'user',
      parts: [
        {
          text: `Query: ${query.trim()}\n\nAvailable memories:\n${manifest}${toolsSection}`,
        },
      ],
    },
  ];

  // 【補足】validate で「manifest に無いパス」を弾くための集合と、パス → 文書の逆引き Map。
  const validFilePaths = new Set(includedDocs.map((doc) => doc.filePath));
  const byFilePath = new Map(includedDocs.map((doc) => [doc.filePath, doc]));

  const response = await runSideQuery<RecallSelectorResponse>(config, {
    purpose: 'auto-memory-recall',
    contents,
    schema: RESPONSE_SCHEMA,
    skipOutputLanguagePreference: true,
    // Caller (`LlmClient.MemoryPrefetchHandle`) owns lifecycle and aborts
    // via its controller on cleanup paths. The 30 s ceiling is a generous
    // safety net that only fires if the model API hangs (network partition,
    // server stall, runaway retry) AND the caller never aborts. Normal
    // recalls take ~1 s; 30 s is far above the long tail so this doesn't
    // re-introduce the 1 s timeout regression that motivated this redesign.
    // Without this ceiling, a callerless invocation would use an
    // unsignalled AbortController and run indefinitely.
    //
    // 日本語
    // ライフサイクルは呼び出し元（`LlmClient.MemoryPrefetchHandle`）が持ち、後始末の経路で
    // 自身のコントローラー経由で中断（abort）する。30 秒の上限は、モデル API がハングし
    // （ネットワーク分断、サーバー停止、暴走リトライ）かつ呼び出し元が一度も中断しない場合に
    // だけ発動する、余裕を持たせた安全網である。通常の想起は約 1 秒なので、30 秒はロングテール
    // よりはるかに上であり、この再設計のきっかけとなった「1 秒タイムアウト」による不具合を
    // 再発させない。この上限がないと、呼び出し元なしの実行では一度もシグナルされない
    // AbortController が使われ、無期限に動き続けてしまう。
    // 【補足】AbortSignal.any([...]) は「いずれかが中断されたら中断される」合成シグナル。
    abortSignal: callerAbortSignal
      ? AbortSignal.any([AbortSignal.timeout(30_000), callerAbortSignal])
      : AbortSignal.timeout(30_000),

    // Uses runSideQuery's default side-query model policy: fast model first,
    // then main session model when no fast model is configured.
    // （runSideQuery 既定のサイドクエリ用モデル方針を使う: まず高速モデル、高速モデルが
    // 未設定ならメインのセッションモデル。）
    systemInstruction: SELECT_MEMORIES_SYSTEM_PROMPT,
    // 【補足】temperature: 0 で出力のばらつきを抑え、選択結果を安定させる。
    config: {
      temperature: 0,
    },
    // 【補足】応答の検証関数。エラーメッセージ文字列を返すと不正応答扱い、null なら合格。
    // 不正時は runSideQuery（utils/sideQuery.ts）が Error を throw し、この関数の呼び出し元
    // （recall.ts）へ例外として伝播する。
    validate: (value) => {
      if (!Array.isArray(value.selected_memories)) {
        return 'Recall selector must return selected_memories array';
      }
      if (value.selected_memories.length > limit) {
        return `Recall selector returned too many documents: ${value.selected_memories.length}`;
      }
      if (
        value.selected_memories.some(
          (filePath) => !validFilePaths.has(filePath),
        )
      ) {
        return 'Recall selector returned unknown file path';
      }
      return null;
    },
  });

  // 【補足】`(doc): doc is ScannedAutoMemoryDocument` は型ガード（type predicate）。
  // filter 後の配列の型から undefined を取り除くための TypeScript 固有の記法。
  return response.selected_memories
    .map((filePath) => byFilePath.get(filePath))
    .filter((doc): doc is ScannedAutoMemoryDocument => doc !== undefined)
    .slice(0, limit);
}
