/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /rename スラッシュコマンドの定義（現在の会話＝セッションの名前を変更する）。
//   - /rename <名前> … 指定した名前を、不可視文字・制御文字を除去してから保存
//   - /rename        … 会話内容から LLM に名前を生成させて保存（SessionTitleService を使用、最大 30 秒）
// 保存は config.persistSessionTitle() が行い、トピック状態（StatusLine の表示やピア一覧の名前）と
// トランスクリプトのメタデータ（/resume の一覧に出る名前）に反映される。
// 名前のサニタイズは、端末表示を壊す制御文字や、見た目を偽装できる双方向テキスト制御文字を防ぐためのセキュリティ対策でもある。

import {
  SessionTitleService,
  extractConversationTitleText,
  getErrorMessage,
  sessionIdContext,
  type Message,
} from '@qwen-code/core';
import { MessageType } from '../types.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';

const USAGE = 'Usage: /rename <name>';

/** Interactive budget for generating a name; the title service's own ceiling is 180 s. */
// 対話中に名前の生成を待つ時間。
// タイトルサービス自身の上限は 180 秒。
const RENAME_GENERATE_TIMEOUT_MS = 30_000;

/** UTF-16 units — the length session-registry.ts keeps when it reads `name`. */
// session-registry.ts が name を読む際に保持する長さ。
// UTF-16 のコード単位で数える。
const SESSION_NAME_MAX_UNITS = 120;

// C0 and C1 controls, zero-width space, bidi marks/embeddings/overrides/isolates,
// word joiner and invisible operators, BOM. Deliberately NOT included: U+200C (ZWNJ)
// and U+200D (ZWJ), which Persian/Arabic/Indic orthography and emoji sequences need,
// and variation selectors U+FE00-U+FE0F and tags U+E0000-U+E007F.
// C0・C1 制御文字、ゼロ幅スペース、双方向テキストのマーク・埋め込み・上書き・分離指定、ワードジョイナー、不可視演算子、BOM を対象とする。
// ペルシア語・アラビア語・インド系文字の表記や絵文字の連結に必要な U+200C（ZWNJ）と U+200D（ZWJ）は残す。
// 異体字セレクター U+FE00～U+FE0F とタグ U+E0000～U+E007F も残す。
const INVISIBLE_OR_CONTROL_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

// 【補足】Intl.Segmenter は文字列を「人が 1 文字と認識する単位（書記素クラスター grapheme cluster）」で区切る標準 API。
// 'und' は特定の言語に依存しない既定ロケール。古い実行環境で使えない場合は null にし、1 コード単位ずつの処理にフォールバックする。
const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('und', { granularity: 'grapheme' })
    : null;

/**
 * Cuts `text` so its UTF-16 length is at most `maxUnits`, never splitting a
 * grapheme cluster (surrogate pairs, ZWJ sequences, flags, combining marks).
 */
// text を UTF-16 で maxUnits 以下に切り詰める。
// サロゲートペアや ZWJ で結んだ文字、国旗、結合文字などの書記素クラスターは分割しない。
function truncateToUnits(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text;
  }
  const clusters = graphemeSegmenter?.segment(text) ?? text;
  let result = '';
  for (const part of clusters) {
    const cluster = typeof part === 'string' ? part : part.segment;
    if (result.length + cluster.length > maxUnits) {
      break;
    }
    result += cluster;
  }
  return result;
}

// 【補足】セッション名の正規化: 不可視文字の除去 → 連続空白を 1 つに → 前後の空白除去 → 最大長に切り詰め。
// 例: "  my\tsession\u200B name\n" → "my session name"
function sanitizeSessionName(raw: string): string {
  const cleaned = raw
    // First, so \uFEFF, \x0B and \x0C are removed rather than turned into spaces.
    // U+FEFF、U+000B、U+000C を空白に変えず取り除くため、先にこの処理を行う。
    .replace(INVISIBLE_OR_CONTROL_RE, '')
    // Then tabs and newlines become one space, so words are never glued together.
    // 次にタブと改行を１つの空白にまとめ、前後の単語がつながらないようにする。
    .replace(/\s+/g, ' ')
    .trim();
  return truncateToUnits(cleaned, SESSION_NAME_MAX_UNITS).trim();
}

function errorResult(content: string): SlashCommandActionReturn {
  return { type: 'message', messageType: 'error', content };
}

// 【補足】会話内容から名前を生成する。戻り値は { name }（成功）か { result }（エラー等の表示内容）のどちらかのユニオン型で、
// 呼び出し側は 'result' in generated で判別する（in 演算子による型の絞り込み）。
// 手順: 会話の有無を確認 → 生成中の表示 → LLM で生成（タイムアウト付き）→ その間にセッションや名前が
// 変わっていないか確認（変わっていれば上書きしない）→ サニタイズして返す。
async function generateSessionName(
  context: CommandContext,
): Promise<{ name: string } | { result: SlashCommandActionReturn }> {
  const config = context.services.agentContext!.config;

  // Only the local TUI hands commands its conversation. `-p`, SDK stream-json
  // and ACP leave `messages` undefined, and per the startup-form convention
  // those surfaces do not inherit generation until they are evaluated
  // separately. A surface that starts populating `messages` turns this on.
  // コマンドに会話を渡すのはローカル TUI だけ。
  // -p、SDK の stream-json、ACP では messages は undefined のため、各起動形式を個別に評価するまで名前の自動生成を適用しない。
  // messages を渡すようになった形式では自動生成が有効になる。
  if (context.messages === undefined) {
    return {
      result: errorResult(`Name generation is not available here. ${USAGE}`),
    };
  }
  const messages = context.messages as Message[];

  if (!extractConversationTitleText(messages)) {
    return {
      result: errorResult(
        `Could not generate a name: no conversation context yet. ${USAGE}`,
      ),
    };
  }

  const sessionId = config.getSessionId();
  const titleBefore = config.topicState.getTopic();

  // Safe-concurrent commands skip the processing indicator, so say something.
  // 並行実行してよいコマンドでは処理中の表示が出ないため、進行中であることを別途知らせる。
  context.ui.addItem(
    { type: MessageType.INFO, text: 'Generating a session name…' },
    Date.now(),
  );

  const service = new SessionTitleService(config);

  // Esc cannot reach a safe-concurrent command, so the timeout is the only
  // abort. `context.abortSignal` is only supplied by surfaces gated off above.
  // 並行実行してよいコマンドには Esc が届かないため、中断はタイムアウトで行う。
  // context.abortSignal が渡される形式は上の判定で除外済み。
  const signal = AbortSignal.timeout(RENAME_GENERATE_TIMEOUT_MS);
  // 【補足】sessionIdContext は AsyncLocalStorage（非同期処理の連鎖を通じて値を引き継ぐ、Java の ThreadLocal に近い仕組み）。
  // run() の中で行う LLM 呼び出しやログ出力が、どのセッションの処理か分かるようにセッション ID を紐付ける。
  const title = await sessionIdContext.run(sessionId, () =>
    service.generateTitle({
      sessionId,
      messages,
      signal,
      currentModel: config.getModel(),
      getModelPolicy: config.getModelPolicy,
    }),
  );

  if (signal.aborted) {
    return { result: errorResult(`Name generation timed out. ${USAGE}`) };
  }
  const generationFailed = errorResult(
    `Could not generate a name from the conversation. ${USAGE}`,
  );
  if (!title) {
    return { result: generationFailed };
  }
  if (config.getSessionId() !== sessionId) {
    return {
      result: errorResult(
        'Session changed while generating a name; nothing was renamed.',
      ),
    };
  }
  const currentTitle = config.topicState.getTopic();
  if (currentTitle !== titleBefore) {
    return {
      result: {
        type: 'local_command_result',
        text: `Session is named: ${currentTitle ?? ''} (a newer rename landed first)`,
      },
    };
  }

  const name = sanitizeSessionName(title);
  return name ? { name } : { result: generationFailed };
}

export const renameCommand: SlashCommand = {
  name: 'rename',
  description: 'Rename the current conversation',
  argumentHint: '[name]',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  // Title persistence is a purely local, serialized write (topic state +
  // transcript metadata), so it is safe to run while the agent is responding.
  // The no-argument path waits on a model call; it guards against a newer
  // rename or a session switch landing in the meantime.
  // タイトルはローカルのトピック状態とトランスクリプトのメタデータに順番に書き込むため、エージェントの応答中にも安全に保存できる。
  // 引数なしの場合はモデルから名前が返るまで待つので、その間に行われた別の改名やセッションの切り替えを確認してから反映する。
  isSafeConcurrent: true,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const config = context.services.agentContext?.config;
    if (!config) {
      return errorResult('Session context not available.');
    }

    const raw = args.trim();
    let name: string;
    if (raw) {
      name = sanitizeSessionName(raw);
      if (!name) {
        return errorResult(
          `That name is empty once invisible characters are removed. ${USAGE}`,
        );
      }
    } else {
      const generated = await generateSessionName(context);
      if ('result' in generated) {
        return generated.result;
      }
      name = generated.name;
    }

    try {
      await config.persistSessionTitle(name);
    } catch (error) {
      return errorResult(`Could not save the name: ${getErrorMessage(error)}`);
    }

    return {
      type: 'local_command_result',
      text: `Session renamed to: ${name}`,
    };
  },
};
