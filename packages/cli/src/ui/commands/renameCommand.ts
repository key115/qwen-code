/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/rename`（別名 `/tag`）コマンドの定義。現在の会話セッションに名前（タイトル）を付ける。
// - `/rename <名前>`: 指定した名前を設定（titleSource = 'manual'）。
// - `/rename` または `/rename --auto`: fast model（軽量な補助モデル）にタイトルを自動生成させる
//   （packages/core/src/services/sessionTitle.ts の tryGenerateSessionTitle()、titleSource = 'auto'）。
// 名前はセッションの JSONL 記録ファイル（ChatRecordingService.recordCustomTitle()）に保存され、
// /resume のセッション一覧や入力欄のタグ表示（context.ui.setSessionName）に使われる。

import {
  SESSION_TITLE_MAX_LENGTH,
  tryGenerateSessionTitle,
  type SessionTitleFailureReason,
} from '@qwen-code/qwen-code-core';
import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

const MAX_TITLE_LENGTH = SESSION_TITLE_MAX_LENGTH;

/**
 * Translate a title-generation failure reason into a human-actionable
 * message. Used by both `/rename` (no args) and `/rename --auto` since they
 * share the same fast-model `tryGenerateSessionTitle` pipeline.
 *
 * 日本語
 * タイトル生成の失敗理由を、ユーザーが次に何をすればよいか分かるメッセージに変換する。
 * `/rename`（引数なし）と `/rename --auto` の両方で使う。どちらも同じ fast model による
 * `tryGenerateSessionTitle` の処理経路を共有しているため。
 */
function titleFailureMessage(reason: SessionTitleFailureReason): string {
  switch (reason) {
    case 'no_fast_model':
      return t(
        'Auto-generating a title requires a fast model. Configure one with `/model --fast <model>`, or pass a name: `/rename <name>`.',
      );
    case 'empty_history':
      return t(
        'No conversation to title yet — send at least one message first.',
      );
    case 'empty_result':
      return t(
        'The fast model returned no usable title. Try `/rename <name>` to set one yourself.',
      );
    case 'aborted':
      return t('Title generation was cancelled.');
    case 'model_error':
      return t(
        'The fast model could not generate a title (rate limit, auth, network error, or unexpected response format). Check debug log or try again.',
      );
    case 'no_client':
      return t('Session is still initializing — try again in a moment.');
    default:
      return t('Could not generate a title.');
  }
}

/**
 * Parse `--auto` out of the args. Kept simple rather than bringing in an
 * argv parser — we only have one flag.
 *
 * Rules:
 * - `--auto` (case-insensitive) sets auto=true.
 * - `--` terminates flag parsing; everything after is positional, so users
 *   can legitimately name sessions starting with `--` via `/rename -- --foo`.
 * - Any other `--xxx` before `--` bubbles up as `unknownFlag` for a clean
 *   error, rather than silently becoming part of the title (`--Auto` typo,
 *   `--help` expectation, etc.).
 *
 * 日本語
 * 引数から `--auto` を取り出す。フラグは 1 つしかないので、argv パーサーを導入せず単純に保っている。
 *
 * ルール:
 * - `--auto`（大文字小文字を区別しない）で auto=true になる。
 * - `--` でフラグの解析を終える。それ以降はすべて位置引数になるので、`/rename -- --foo` のように
 *   `--` で始まるセッション名も正しく付けられる。
 * - `--` より前にあるその他の `--xxx` は、黙ってタイトルの一部にするのではなく `unknownFlag` として
 *   返し、分かりやすいエラーにする（`--Auto` の打ち間違いや `--help` を期待した入力など）。
 * 【補足】例: `--auto` → { auto: true, positional: '' }、`my  title` → { auto: false, positional: 'my title' }
 * （連続する空白は 1 つに正規化される）。改行は事前に空白へ置換される。
 */
function parseArgs(raw: string): {
  auto: boolean;
  positional: string;
  unknownFlag?: string;
} {
  const trimmed = raw.trim().replace(/[\r\n]+/g, ' ');
  if (!trimmed) return { auto: false, positional: '' };
  const parts = trimmed.split(/\s+/);
  let auto = false;
  let unknownFlag: string | undefined;
  let flagsDone = false;
  const rest: string[] = [];
  for (const p of parts) {
    if (!flagsDone && p === '--') {
      flagsDone = true;
      continue;
    }
    if (!flagsDone && p.startsWith('--')) {
      if (p.toLowerCase() === '--auto') {
        auto = true;
        continue;
      }
      if (!unknownFlag) unknownFlag = p;
      continue;
    }
    rest.push(p);
  }
  return { auto, positional: rest.join(' '), unknownFlag };
}

export const renameCommand: SlashCommand = {
  name: 'rename',
  altNames: ['tag'],
  kind: CommandKind.BUILT_IN,
  get description() {
    return t(
      'Rename the current conversation. --auto lets the fast model pick a title.',
    );
  },
  argumentHint: '[--auto] [<name>]',
  completion: async (_context, partialArg) => {
    // Only `--auto` is a structured option — the rest is a free-text
    // title and shouldn't be auto-completed (we don't want the picker to
    // try to "guess" what name the user wants). Match /model's empty-arg
    // contract too: return null so the completion menu stays closed
    // until the user starts typing a flag.
    //
    // 日本語
    // 構造化されたオプションは `--auto` だけで、残りは自由入力のタイトルなので自動補完しない
    // （ユーザーが付けたい名前を補完 UI に「推測」させたくない）。/model の空引数時の約束事にも合わせ、
    // ユーザーがフラグを入力し始めるまでは null を返して補完メニューを閉じたままにする。
    const trimmed = partialArg.trim();
    if (trimmed && '--auto'.startsWith(trimmed)) {
      return [
        {
          value: '--auto',
          description: t(
            'Let the fast model generate a sentence-case title from the conversation so far.',
          ),
        },
      ];
    }
    return null;
  },
  action: async (context, args): Promise<SlashCommandActionReturn> => {
    const { config } = context.services;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config is not available.'),
      };
    }

    // 【補足】分割代入（destructuring）で戻り値オブジェクトの各プロパティを個別の変数に取り出している。
    const { auto, positional, unknownFlag } = parseArgs(args);
    if (unknownFlag) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Unknown flag "{{flag}}". Supported: --auto. To use this as a literal name, run `/rename -- {{flag}}`.',
          { flag: unknownFlag },
        ),
      };
    }
    let name = positional;
    // Track where the title came from so the session picker can dim
    // auto-generated titles; only explicit user text stays 'manual'.
    // 日本語: セッション選択画面が自動生成タイトルを薄く表示できるよう、タイトルの出どころを記録する。
    // ユーザーが明示的に入力した文字列だけが 'manual' になる。
    const titleSource: 'auto' | 'manual' = name ? 'manual' : 'auto';

    if (auto && positional) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          '/rename --auto does not take a name. Use `/rename <name>` to set a name yourself.',
        ),
      };
    }

    if (!name) {
      // Both `/rename` (no args) and `/rename --auto` go through the same
      // schema-enforced sentence-case pipeline backed by the fast model.
      // The flag is now just an explicitness marker (no semantic divergence
      // beyond the spinner copy), so users who type `/rename` get the same
      // quality of title without remembering the flag.
      //
      // 日本語
      // `/rename`（引数なし）と `/rename --auto` はどちらも、fast model を使いスキーマで
      // 文頭のみ大文字（sentence case）を強制する同じ処理経路を通る。フラグは今では明示のための
      // 印にすぎず（スピナーの文言以外に意味上の違いはない）、`/rename` と打つだけのユーザーも
      // フラグを覚えずに同じ品質のタイトルを得られる。
      // 【補足】以下は「Generating session title.」「..」「...」と 500ms ごとに点を増やす簡易スピナー。
      // setInterval のタイマーは finally で必ず clearInterval する。
      const dots = ['.', '..', '...'];
      let dotIndex = 0;
      const baseText = t('Generating session title');
      context.ui.setPendingItem({
        type: 'info',
        text: baseText + dots[dotIndex],
      });
      const timer = setInterval(() => {
        dotIndex = (dotIndex + 1) % dots.length;
        context.ui.setPendingItem({
          type: 'info',
          text: baseText + dots[dotIndex],
        });
      }, 500);
      // try/finally ensures the spinner stops even if tryGenerateSessionTitle
      // ever throws (it currently swallows internally, but defensively so
      // future regressions don't leak an interval timer).
      //
      // 日本語
      // try/finally により、tryGenerateSessionTitle が万一例外を投げてもスピナーは止まる
      // （現状は内部で例外を握りつぶしているが、将来の不具合でインターバルタイマーが漏れないよう防御的にしている）。
      // 【補足】`Awaited<ReturnType<typeof f>>` は「関数 f の戻り値の Promise を解いた型」を表す型演算。
      let outcome: Awaited<ReturnType<typeof tryGenerateSessionTitle>>;
      try {
        const userDisplayTexts =
          config.getChatRecordingService()?.getUserDisplayTextsForTitle?.() ??
          [];
        // 【補足】直近のユーザー入力が `/rename` や `/tag --auto` 自体であれば、タイトル生成の材料から
        // 除外する（コマンド文字列がタイトルに影響しないようにするため）。`at(-1)` は末尾要素の取得。
        const lastDisplayText = userDisplayTexts.at(-1)?.trim();
        const titleDisplayTexts = lastDisplayText?.match(
          /^\/(?:rename|tag)(?:\s+--auto)?$/i,
        )
          ? userDisplayTexts.slice(0, -1)
          : userDisplayTexts;
        // 【補足】ESC で中断できるよう context.abortSignal を渡す。無い場合（非対話など）は
        // 中断されないダミーのシグナルを渡す。
        outcome = await tryGenerateSessionTitle(
          config,
          context.abortSignal ?? new AbortController().signal,
          titleDisplayTexts,
          config.getChatRecordingService()?.getModPromptKeysForTitle?.(),
        );
      } finally {
        clearInterval(timer);
        context.ui.setPendingItem(null);
      }
      if (!outcome.ok) {
        return {
          type: 'message',
          messageType: 'error',
          content: titleFailureMessage(outcome.reason),
        };
      }
      name = outcome.title;
    }

    if (name.length > MAX_TITLE_LENGTH) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Name is too long. Maximum {{max}} characters.', {
          max: String(MAX_TITLE_LENGTH),
        }),
      };
    }

    // Record the custom title in the current session's JSONL file
    // 現在のセッションの JSONL ファイルにカスタムタイトルを記録する。
    const chatRecordingService = config.getChatRecordingService();
    if (chatRecordingService) {
      const ok = await chatRecordingService.recordCustomTitle(
        name,
        titleSource,
      );
      if (!ok) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Failed to rename session.'),
        };
      }
    } else {
      // Fallback: write via SessionService for non-recording sessions
      // 代替手段: 記録を行っていないセッションでは SessionService 経由で書き込む。
      const sessionId = config.getSessionId();
      const sessionService = config.getSessionService();
      const success = await sessionService.renameSession(
        sessionId,
        name,
        titleSource,
      );
      if (!success) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Failed to rename session.'),
        };
      }
    }

    // Update the UI tag in the input prompt
    // 入力プロンプトに表示される UI 上のタグを更新する。
    context.ui.setSessionName(name);

    return {
      type: 'message',
      messageType: 'info',
      content: t('Session renamed to "{{name}}"', { name }),
    };
  },
};
