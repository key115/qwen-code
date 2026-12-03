/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n';
import { describeMicError } from './capture-utils';
import { formatVoiceError } from './voice-error';

// 【補足】このファイルの役割: voice/voice-error.ts の formatVoiceError() のテスト。
// 音声入力（マイク取得・サーバー側の音声文字起こし）で発生する英語のエラーメッセージを、
// UI の表示言語（en / zh-CN）に合わせた文言へ変換できるかを検証する。
// formatVoiceError() は voice/VoiceButton.tsx でエラー表示用に呼ばれる。
// エラーメッセージの英語文字列はデーモン（サーバー）側との「通信上の語彙」なので、
// 1 文字でもずれると翻訳されずフォールバック文言になってしまう。それを防ぐための回帰テスト。

// 【補足】[入力の英語メッセージ, 期待する中国語訳] の組の一覧。
// `as const` は TypeScript の構文で、配列を読み取り専用のタプル（tuple）として型推論させる。
// Java には直接の対応はないが「要素ごとに具体的なリテラル型を持つ不変配列」と考えるとよい。
// これにより it.each の引数 (message, expected) が string として正しく型付けされる。
// describeMicError() はブラウザの getUserMedia() 失敗時の DOMException 名から英語メッセージを作る関数で、
// その出力も翻訳対象に含まれることを確認している。
const errors = [
  ['Cannot reach the service.', '无法连接服务。'],
  [
    'No voice model is configured for this workspace.',
    '当前工作区未配置语音模型。',
  ],
  ['Voice transcription failed. Please try again.', '语音转写失败，请重试。'],
  ['Voice transcription failed.', '语音转写失败，请重试。'],
  [
    'Too many voice sessions in progress; try again shortly.',
    '正在进行的语音会话过多，请稍后重试。',
  ],
  [
    'Microphone capture is not supported in this browser.',
    '此浏览器不支持麦克风采集。',
  ],
  [
    'Microphone needs a secure context — open the Web Shell via localhost/127.0.0.1 or https.',
    '麦克风需要安全上下文，请通过 localhost、127.0.0.1 或 HTTPS 打开 Web Shell。',
  ],
  ['Voice capture timed out while starting.', '语音采集启动超时，请重试。'],
  [
    'Voice capture buffer limit reached while starting.',
    '启动期间的语音缓冲区已达上限，请重试。',
  ],
  [
    'No response from server. Check that the voice model is running.',
    '服务器无响应，请检查语音模型是否正在运行。',
  ],
  [
    'Voice capacity is temporarily unavailable. Retry shortly.',
    '语音服务容量暂时不足，请稍后重试。',
  ],
  ['Transcription timed out.', '语音转写超时，请重试。'],
  ['Failed to finalize voice transcription.', '无法结束语音转写，请重试。'],
  ['Voice session exceeded the time limit.', '语音会话已超过时间限制。'],
  [
    'Recording is too long for transcription (max ~5 minutes).',
    '录音过长，无法转写（最长约 5 分钟）。',
  ],
  [
    'Queued voice audio exceeded the memory limit.',
    '排队的语音音频已超过内存限制，请重试。',
  ],
  [describeMicError({ name: 'NotFoundError' }), '未找到麦克风，请连接后重试。'],
  [
    describeMicError({ name: 'NotReadableError' }),
    '麦克风正被其他应用占用，请关闭该应用后重试。',
  ],
  [
    describeMicError({ name: 'NotAllowedError' }),
    '麦克风权限被阻止。请点击地址栏中的摄像头或锁图标，允许此网站使用麦克风，并在系统设置 → 隐私 → 麦克风中允许浏览器使用麦克风，然后重试。',
  ],
  ['Voice error', '语音错误'],
] as const;

describe('formatVoiceError', () => {
  // 【補足】既知の英語メッセージがすべて中国語訳に変換されることを確認する。
  // it.each は配列の各要素ごとにテストケースを生成する（JUnit の @ParameterizedTest に相当）。
  // タイトル中の %s には各要素の第 1 引数（英語メッセージ）が埋め込まれる。
  it.each(errors)('translates %s into Chinese', (message, expected) => {
    expect(formatVoiceError(message, getTranslator('zh-CN'))).toBe(expected);
  });

  // 【補足】英語ロケールでは基本的に元のメッセージがそのまま返ることを確認する。
  // 例外として 'Voice transcription failed.'（末尾に案内なし）は同じ翻訳キーに対応付けられているため、
  // 「Please try again.」付きの標準文言に正規化される。
  it.each(errors)('provides English feedback for %s', (message) => {
    const expected =
      message === 'Voice transcription failed.'
        ? 'Voice transcription failed. Please try again.'
        : message;
    expect(formatVoiceError(message, getTranslator('en'))).toBe(expected);
  });

  // 【補足】サンプリングレート不一致エラーは数値を含む可変メッセージなので、固定の対応表ではなく
  // 正規表現で数値を取り出して翻訳テンプレートに埋め込む。数値が失われないことを確認する。
  it('preserves numeric sample-rate diagnostics in both languages', () => {
    const error = 'Browser audio rate 48000 Hz is not the required 16000 Hz.';
    expect(formatVoiceError(error, getTranslator('en'))).toBe(error);
    expect(formatVoiceError(error, getTranslator('zh-CN'))).toBe(
      '浏览器音频采样率为 48000 Hz，不符合要求的 16000 Hz。',
    );
  });

  // 【補足】WebSocket の切断メッセージ「Voice connection closed (code=..., reason=...)」の検証。
  // 各要素は [サーバーが送る close reason, 期待する中国語の理由, 期待する英語の理由]。
  // 1. close code（ここでは 1012 = サービス再起動）はそのまま残す
  // 2. reason 部分だけを既知の語彙で翻訳する
  // 3. 未知の reason は「未知原因 / unknown reason」に置き換える
  //    （サーバー内部の文字列をそのまま画面に出さないため）
  it.each([
    ['none', '未提供原因', 'no reason provided'],
    ['busy', '语音服务繁忙', 'voice service busy'],
    ['Connection cap', '连接数已达上限', 'connection limit reached'],
    ['Server shutting down', '服务器正在关闭', 'server shutting down'],
    ['Workspace removed', '工作区已移除', 'workspace removed'],
    [
      'Workspace trust reconfigured',
      '工作区信任设置已更改',
      'workspace trust settings changed',
    ],
    [
      'Workspace runtime reconfigured',
      '工作区运行时已重新配置',
      'workspace runtime reconfigured',
    ],
    ['voice error', '语音转写失败', 'voice transcription failed'],
    ['unknown upstream reason', '未知原因', 'unknown reason'],
  ])('translates close reason %s and preserves the code', (reason, zh, en) => {
    const error = `Voice connection closed (code=1012, reason=${reason}).`;
    expect(formatVoiceError(error, getTranslator('zh-CN'))).toBe(
      `语音连接已关闭（错误码：1012，原因：${zh}）。`,
    );
    expect(formatVoiceError(error, getTranslator('en'))).toBe(
      `Voice connection closed (code=1012, reason=${en}).`,
    );
  });

  // 【補足】close reason の語彙（ここでは 'busy'）がエラーメッセージとして単独で渡された場合も
  // 翻訳されることを確認する（切断理由がそのままエラー文字列として届くケースへの対応）。
  it('translates a direct capacity close reason', () => {
    expect(formatVoiceError('busy', getTranslator('zh-CN'))).toBe(
      '语音服务繁忙',
    );
    expect(formatVoiceError('busy', getTranslator('en'))).toBe(
      'voice service busy',
    );
  });

  // 【補足】未知のエラー（ブラウザの予期せぬ例外、上流の内部情報を含みうる文字列、空文字）は
  // 原文を表示せず、汎用の「文字起こしに失敗しました。再試行してください」に置き換えることを確認する。
  // 内部のエンドポイント名などがユーザーに漏れないようにする意図。
  it.each(['Unexpected browser exception', 'private upstream endpoint', ''])(
    'uses localized fallback for unknown error %s',
    (error) => {
      expect(formatVoiceError(error, getTranslator('zh-CN'))).toBe(
        '语音转写失败，请重试。',
      );
      expect(formatVoiceError(error, getTranslator('en'))).toBe(
        'Voice transcription failed. Please try again.',
      );
    },
  );

  // 【補足】メッセージ自体が undefined（エラー状態だが文言なし）のときは
  // 「Voice error / 语音错误」という最小限の表示になることを確認する。
  it('localizes the missing-message fallback', () => {
    expect(formatVoiceError(undefined, getTranslator('zh-CN'))).toBe(
      '语音错误',
    );
    expect(formatVoiceError(undefined, getTranslator('en'))).toBe(
      'Voice error',
    );
  });
});
