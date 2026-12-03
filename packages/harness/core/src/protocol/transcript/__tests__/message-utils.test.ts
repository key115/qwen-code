/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { LOCAL_COMMAND_CAVEAT } from '../../../constants/xmlTags.js';
import { createToolResultMessage, createUserMessage } from '../conversions.js';
import {
  countHumanPromptMessages,
  getDisplayablePromptText,
  getDisplayableUserText,
  getRealUserPromptText,
  getUserPromptFallbackText,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  isMeaningfulUserPromptMessage,
  isHiddenUserMessageInDefaultHistory,
  isReplayableUserMessage,
  isSyntheticMessage,
  parseLocalCommandStdoutText,
} from '../message-utils.js';

// 【補足】このファイルの役割: ../message-utils.ts の「user メッセージから人間向けの文字列を取り出す・分類する」
// ヘルパー群のテスト。トランスクリプト上の user メッセージには、人間の入力以外にも CLI が差し込んだ
// XML 風タグ付きのテキスト（<command-name>…（スラッシュコマンド）、<bash-input>（! で始まるシェル入力）、
// <local-command-stdout>（ローカルコマンドの出力）、<system-reminder>・<hook_context>・<loaded_context>
// （モデル向けの内部コンテキスト）など）が混在する。これらを
//   - 画面表示用の文字列に変換する（getDisplayablePromptText / getDisplayableUserText）
//   - 「人間の本当のプロンプト」（real）と「代替表示用」（fallback：コマンドなど）に分類する
//     （getRealUserPromptText / getUserPromptFallbackText）。セッション一覧やタイトル生成で使われる
//   - 内部用メッセージを隠す・SDK への再生（replay）対象から外す
// といった処理が正しく行われ、内部コンテキスト（AGENTS.md の指示など）が利用者に漏れないことを確認する。

describe('message-utils displayable user text', () => {
  // 【補足】humanInput.mode === 'prompt' の人間入力だけを数える。bash 入力・内部メタ（isMeta）・ツール結果は数えない。
  it('counts only persisted human prompt inputs', () => {
    const prompt = createUserMessage('fix the bug', {
      humanInput: { text: 'fix the bug', mode: 'prompt' },
    });
    const bash = createUserMessage('<bash-input>npm test</bash-input>', {
      humanInput: { text: 'npm test', mode: 'bash' },
    });
    const internal = createUserMessage('internal context', { isMeta: true });
    const toolResult = createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tool-1', content: 'done', is_error: false }
    ], 'assistant-1');

    expect(
      countHumanPromptMessages([prompt, bash, internal, toolResult]),
    ).toBe(1);
  });

  // 【補足】既知のタグを表示用文字列に変換する例: スラッシュコマンドは '/remote-control'、
  // bash 入力は先頭に '! ' を付けた形、ローカルコマンドの出力は中身のテキスト。
  it('renders known XML transcript payloads into user-facing text', () => {
    expect(
      getDisplayablePromptText(
        '<command-name>/remote-control</command-name>\n<command-message>remote-control</command-message>\n<command-args></command-args>',
      ),
    ).toBe('/remote-control');

    expect(getDisplayablePromptText('<bash-input>npm test</bash-input>')).toBe(
      '! npm test',
    );

    expect(
      getDisplayablePromptText(
        '<local-command-stdout>Model set to efficient\n(persisted)</local-command-stdout>',
      ),
    ).toBe('Model set to efficient\n(persisted)');
  });

  // 【補足】内部用（ローカルコマンドの注意書き、<system-reminder>、未知のタグ）は undefined を返して表示しない。
  // 生のタグ文字列が画面に出てしまうのを防ぐ。
  it('suppresses internal XML transcript payloads instead of leaking raw tags', () => {
    expect(getDisplayablePromptText(LOCAL_COMMAND_CAVEAT)).toBeUndefined();
    expect(
      getDisplayablePromptText('<system-reminder>internal</system-reminder>'),
    ).toBeUndefined();
    expect(
      getDisplayablePromptText('<unknown-internal>value</unknown-internal>'),
    ).toBeUndefined();
  });

  // 【補足】先頭にフックが差し込んだコンテキスト（<hook_context>、<system-reminder>）があっても、その後ろの
  // 利用者の本文だけを取り出す。例の中国語は「[安全セッション] セッション開始」「write ツールで test.txt を作って」
  // 「再試行」の意。
  it('preserves user text after leading hook context blocks', () => {
    expect(
      getDisplayablePromptText(
        '<hook_context>[安全会话] 会话已启动</hook_context>\n\n用write工具创建一个文件test.txt',
      ),
    ).toBe('用write工具创建一个文件test.txt');

    expect(
      getDisplayablePromptText(
        '<system-reminder>memory context</system-reminder>\n\n<hook_context source="SessionStart">audit context</hook_context>\n\n重试',
      ),
    ).toBe('重试');
  });

  // 【補足】<loaded_context>（プロジェクトの指示ファイル等を読み込んだ内部コンテキスト）を取り除いてから表示・分類する。
  // getDisplayableUserText は改行を保持し、getRealUserPromptText は空白（改行含む）を 1 つのスペースに正規化する。
  // どちらにも内部コンテキストの文字列が含まれないことを確認する。
  it('strips loaded context before displaying and classifying a delegated prompt', () => {
    const message = createUserMessage(
      '<loaded_context>\n<project_context>internal AGENTS instructions</project_context>\n</loaded_context>\n\nReview this commit for efficiency only.\nDo not modify code.',
    );

    expect(getDisplayableUserText(message)).toBe(
      'Review this commit for efficiency only.\nDo not modify code.',
    );
    expect(getRealUserPromptText(message)).toBe(
      'Review this commit for efficiency only. Do not modify code.',
    );
    expect(getDisplayableUserText(message)).not.toContain('loaded_context');
    expect(getRealUserPromptText(message)).not.toContain('AGENTS');
  });

  // 【補足】内部コンテキストだけのメッセージや、閉じタグが無い壊れたメッセージは、安全側に倒して全体を非表示にする
  // （壊れたタグの後ろの 'visible text' も出さない。内部情報の漏れを確実に防ぐため）。
  it('keeps context-only and malformed internal payloads hidden', () => {
    const contextOnly = createUserMessage(
      '<loaded_context><project_context>internal</project_context></loaded_context>',
    );
    const malformed = createUserMessage(
      '<loaded_context><project_context>internal</project_context>visible text',
    );

    expect(getDisplayableUserText(contextOnly)).toBeUndefined();
    expect(getRealUserPromptText(contextOnly)).toBeNull();
    expect(getDisplayableUserText(malformed)).toBeUndefined();
    expect(getRealUserPromptText(malformed)).toBeNull();
  });

  // 【補足】'/model efficient' のようなスラッシュコマンドは「本当のプロンプト」ではなく fallback（代替表示）に分類される。
  it('classifies a command after loaded context as a prompt fallback', () => {
    const message = createUserMessage(
      '<loaded_context><project_context>internal</project_context></loaded_context>\n\n/model efficient',
    );

    expect(getDisplayableUserText(message)).toBe('/model efficient');
    expect(getUserPromptFallbackText(message)).toBe('/model efficient');
    expect(getRealUserPromptText(message)).toBeNull();
  });

  // 【補足】'/' で始まっても、絶対パスで始まる普通の質問（中国語部分は「この中に何がある？」）はコマンド扱いせず real に分類する。
  it('classifies an absolute-path prompt as real user text', () => {
    const text = '/Users/me/project 这里面有啥';
    const message = createUserMessage(text);

    expect(getDisplayableUserText(message)).toBe(text);
    expect(getUserPromptFallbackText(message)).toBeNull();
    expect(getRealUserPromptText(message)).toBe(text);
  });

  // 【補足】複数のテキストブロックから、内部用（注意書き）を除いて表示可能なものだけを改行で連結する。
  it('extracts displayable text from mixed user text blocks', () => {
    const message = createUserMessage([
      { type: 'text', text: LOCAL_COMMAND_CAVEAT },
      {
        type: 'text',
        text: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>efficient</command-args>',
      },
      { type: 'text', text: 'plain follow-up' },
    ]);

    expect(getDisplayableUserText(message)).toBe(
      '/model efficient\nplain follow-up',
    );
  });

  // 【補足】テスト名の訳:「内容が空のときは表示テキストも人間のプロンプトも生成しない」。
  it('内容为空时不生成展示文本或人类提示词', () => {
    const emptyMessage = createUserMessage([]);

    expect(getDisplayableUserText(emptyMessage)).toBeUndefined();
    expect(getRealUserPromptText(emptyMessage)).toBeNull();
    expect(getUserPromptFallbackText(emptyMessage)).toBeNull();
    expect(isMeaningfulUserPromptMessage(emptyMessage)).toBe(false);
  });

  // 【補足】普通のテキストは、トランスクリプト表示用（getDisplayableUserText）では改行・インデントをそのまま保持する。
  // 一方 getDisplayablePromptText は 1 行表示用で、連続する空白を 1 つのスペースにまとめる。
  // 例の中国語は「組み込みツールを順に呼ぶ / Read - ファイル内容を読む / Write - ファイルを作成・上書き」の意。
  it('preserves plain user text whitespace for transcript display', () => {
    const message = createUserMessage(
      '依次调用内置工具\n内置工具\n\n   - Read - 读取文件内容\n   - Write - 创建/覆盖文件',
    );

    expect(getDisplayableUserText(message)).toBe(
      '依次调用内置工具\n内置工具\n\n   - Read - 读取文件内容\n   - Write - 创建/覆盖文件',
    );
    expect(getDisplayablePromptText(getDisplayableUserText(message))).toBe(
      '依次调用内置工具 内置工具 - Read - 读取文件内容 - Write - 创建/覆盖文件',
    );
  });

  // 【補足】ローカルコマンドの出力は表示はするが、プロンプトの代替（fallback）には分類しない。
  // ただし「意味のある user メッセージ」としては扱う（isMeaningfulUserPromptMessage が true）。
  it('does not classify local command output as a prompt fallback', () => {
    const content = '<local-command-stdout>Saved settings</local-command-stdout>';
    const message = createUserMessage(content);

    expect(parseLocalCommandStdoutText(content)).toBe(
      'Saved settings',
    );
    expect(getDisplayableUserText(message)).toBe('Saved settings');
    expect(getUserPromptFallbackText(message)).toBeNull();
    expect(isMeaningfulUserPromptMessage(message)).toBe(true);
  });

  // 【補足】ツール実行中に利用者が中断したとき CLI が挿入する定型文（INTERRUPT_MESSAGE_FOR_TOOL_USE）は
  // 人間の入力ではなく合成（synthetic）メッセージ扱い。表示せず、既定の履歴では隠し、意味のある入力とも数えない。
  it('treats interruption marker text as synthetic transcript content', () => {
    const message = createUserMessage([
      { type: 'text', text: INTERRUPT_MESSAGE_FOR_TOOL_USE },
    ]);

    expect(getDisplayablePromptText(INTERRUPT_MESSAGE_FOR_TOOL_USE)).toBe(
      undefined,
    );
    expect(getDisplayableUserText(message)).toBe(undefined);
    expect(isHiddenUserMessageInDefaultHistory(message)).toBe(true);
    expect(isMeaningfulUserPromptMessage(message)).toBe(false);
    expect(isSyntheticMessage(message)).toBe(true);
  });

  // 【補足】SDK にメッセージを再生（replay）するとき対象にするのは、利用者が入力した公開してよいもの
  // （スラッシュコマンドを含む）だけ。内部メタ、表示専用（圧縮の要約）、ツール結果、合成メッセージは除外する。
  it('selects only public user input for SDK replay', () => {
    const commandMessage = createUserMessage(
      '<command-message>init</command-message>\n<command-name>/init</command-name>',
    );
    const metaMessage = createUserMessage('quick init prompt', {
      isMeta: true,
    });
    const transcriptOnlyMessage = createUserMessage('compact summary', {
      isVisibleInTranscriptOnly: true,
    });
    const toolResultMessage = createToolResultMessage([
      { type: 'tool_result', tool_use_id: 'tool-1', content: 'done', is_error: false }
    ], 'assistant-1');
    const syntheticMessage = createUserMessage([
      { type: 'text', text: INTERRUPT_MESSAGE_FOR_TOOL_USE },
    ]);

    expect(isReplayableUserMessage(commandMessage)).toBe(true);
    expect(isReplayableUserMessage(metaMessage)).toBe(false);
    expect(isReplayableUserMessage(transcriptOnlyMessage)).toBe(false);
    expect(isReplayableUserMessage(toolResultMessage)).toBe(false);
    expect(isReplayableUserMessage(syntheticMessage)).toBe(false);
  });
});
