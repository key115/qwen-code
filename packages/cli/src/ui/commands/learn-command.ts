/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/learn` の定義。
// ファイル・ディレクトリ・URL・テキスト・動画などの知識ソースから、再利用可能な「スキル」（SKILL.md）を
// 作成するよう LLM に依頼する。コマンド自体はスキルを書かず、'submit_prompt' で通常のターンとして
// モデルに依頼し、モデルが read_file / web_fetch / write_file 等のツールで作成する。
// - プロンプトの組み立ては packages/core/src/memory/learn-skill-agent.ts（buildLearnSkillPrompt /
//   buildLearnVideoSkillRequest / parseLearnVideoInput）が担当する。
// - 動画入力（.mp4/.webm/.mov/.m4v のローカルファイルやリモート URL）は、モデルとプロバイダーが
//   ネイティブ動画入力に対応している場合だけ、動画データを添付した形で送る。
// - 登録先: packages/cli/src/services/BuiltinCommandLoader.ts（非対話モードは supportedModes に含まれない）
import {
  AuthType,
  buildLearnSkillPrompt,
  buildLearnVideoSkillRequest,
  expandHomeDir,
  parseLearnVideoInput,
  readPathFromWorkspace,
} from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';
import { t } from '../../i18n/index.js';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';

export const learnCommand: SlashCommand = {
  name: 'learn',
  get description() {
    return t(
      'Create a reusable skill from a knowledge source (file, URL, conversation, or text).',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'acp'] as const,
  argumentHint: '<path|URL|text> [focus]',
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn | void> => {
    const rawInput = args.trim();
    if (!rawInput) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Usage: /learn <path|URL|text> [focus]\nExamples:\n  /learn https://docs.example.com/api\n  /learn ~/projects/acme-sdk\n  /learn Our deploy process: ssh to prod, run migrate, restart',
        ),
      };
    }

    const config = context.services.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const projectRoot = config.getProjectRoot();
    // 【補足】入力の先頭トークンが動画（拡張子や YouTube URL）なら LearnVideoInput、そうでなければ null。
    // kind は 'local'（ローカルファイル）/ 'remote'（直接の動画 URL）/ 'youtube'（YouTube ページ）の 3 種類。
    const video = parseLearnVideoInput(rawInput);

    if (video) {
      // 【補足】YouTube のページ URL は動画ファイルそのものではないため、ネイティブ動画入力として送れない。
      if (video.kind === 'youtube') {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            'YouTube page URLs cannot be sent as native video input. Download the video into your workspace and pass the local video file path to /learn.',
          ),
        };
      }

      // 【補足】動画を送れる条件: (1) 現在のモデルの入力モダリティが動画に対応している、かつ
      // (2) 認証方式が OpenAI 互換 API か Qwen OAuth（動画を送る転送経路が実装されているプロバイダー）。
      const authType = config.getContentGeneratorConfig()?.authType;
      const supportsVideoTransport =
        authType === AuthType.USE_OPENAI || authType === AuthType.QWEN_OAUTH;
      if (
        config.getEffectiveInputModalities().video !== true ||
        !supportsVideoTransport
      ) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            'The current model or provider does not support native video input for /learn. Switch to a video-capable model on an OpenAI-compatible provider and try again.',
          ),
        };
      }

      // 【補足】Part は @google/genai のメッセージ構成要素（テキストや inlineData=Base64 のバイナリ等）。
      // ローカル動画の場合はファイルを読み込み、inlineData を持つ Part としてプロンプトに添付する。
      let localVideoPart: Part | undefined;
      if (video.kind === 'local') {
        let parts: Array<string | Part>;
        try {
          // 【補足】readPathFromWorkspace はワークスペース境界の内側のパスだけを読む（外側は例外になる）。
          // expandHomeDir で `~/...` をホームディレクトリの絶対パスに展開してから渡す。
          parts = await readPathFromWorkspace(
            expandHomeDir(video.source),
            config,
          );
        } catch {
          // The first token looked like a video path but does not resolve in
          // the workspace — e.g. prose such as "demo.mov is how we record …",
          // or a file the user has not copied into the workspace. Learn the raw
          // input as text instead of dead-ending on a hard error.
          //
          // 日本語
          // 先頭トークンは動画パスのように見えたが、ワークスペース内で解決できなかった
          // （例: "demo.mov is how we record …" のような文章や、ユーザーがまだワークスペースにコピーしていないファイル）。
          // 致命的なエラーで行き止まりにせず、入力全体をテキストとして学習させる。
          return {
            type: 'submit_prompt',
            content: await buildLearnSkillPrompt(rawInput, projectRoot),
          };
        }

        // 【補足】`(part): part is Part => ...` は型ガード（type predicate）。
        // true を返した要素は Part 型として扱われるので、find の結果が `string | Part` ではなく Part になる。
        localVideoPart = parts.find(
          (part): part is Part =>
            typeof part !== 'string' &&
            part.inlineData?.mimeType?.startsWith('video/') === true,
        );
        // Defence-in-depth: the fileUtils MIME mapping now stamps a video type
        // for every extension the parser accepts, so mime/lite no longer needs
        // help here. Only relabel when the read produced exactly one inline
        // part, so a directory (e.g. "clips.mp4/") is never relabelled as a
        // single video.
        //
        // 日本語
        // 多重防御（defence-in-depth）: fileUtils の MIME 対応表は、パーサーが受け付けるすべての拡張子に
        // 動画の MIME タイプを付けるようになったので、ここで mime/lite を補う必要はもう無い。
        // 読み込み結果がインライン Part をちょうど 1 つだけ含む場合に限ってラベルを付け替えることで、
        // ディレクトリ（例: "clips.mp4/"）が単一の動画として誤ってラベル付けされないようにする。
        if (!localVideoPart) {
          const inlineParts = parts.filter(
            (part): part is Part =>
              typeof part !== 'string' && part.inlineData != null,
          );
          if (inlineParts.length === 1 && inlineParts[0].inlineData) {
            inlineParts[0].inlineData.mimeType = video.mimeType;
            localVideoPart = inlineParts[0];
          }
        }

        // 【補足】それでも動画 Part が得られなければ、readPathFromWorkspace が返した文字列（エラー説明等）を添えて失敗を返す。
        if (!localVideoPart) {
          const errorDetail = parts
            .filter((p): p is string => typeof p === 'string')
            .join(' ');
          return {
            type: 'message',
            messageType: 'error',
            content: errorDetail
              ? `${t('The local video could not be attached for /learn.')} ${errorDetail}`
              : t('The local video could not be attached for /learn.'),
          };
        }
      }

      // 【補足】リモート動画は localVideoPart が undefined のまま渡され、core 側で fileData（fileUri=URL）の Part になる。
      // ここでの content は文字列ではなく [動画 Part, 指示テキスト Part] という Part の配列になる。
      return {
        type: 'submit_prompt',
        content: await buildLearnVideoSkillRequest(
          video,
          projectRoot,
          localVideoPart,
        ),
      };
    }

    // 【補足】動画以外（パス・URL・テキスト）は、知識ソースを <user_data> で囲んだ通常のテキストプロンプトを送る。
    return {
      type: 'submit_prompt',
      content: await buildLearnSkillPrompt(rawInput, projectRoot),
    };
  },
};
