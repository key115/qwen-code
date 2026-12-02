/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, type RefObject } from 'react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { HistoryItemWithoutId } from '../types.js';
import { t } from '../../i18n/index.js';
import {
  useVoiceInput,
  type MicrophonePermission,
  type VoiceTranscriber,
} from './use-voice-input.js';
import { createVoiceRecorder } from '../voice/voice-recorder.js';
import {
  assertVoiceBaseUrlNetworkAllowed,
  isKeytermEcho,
  isStreamingVoiceModel,
  resolveVoiceStreamConfig,
  transcribeVoiceAudio,
} from '../voice/voice-transcriber.js';
import { refineVoiceTranscript } from '../voice/voice-refine.js';
import { openQwenAsrRealtimeStream } from '../voice/qwen-asr-realtime-session.js';
import { openVoiceStream } from '../voice/voice-stream-session.js';
import { openVoiceStreamWithRetry } from '../voice/voice-stream-retry.js';

// 【補足】このファイルの役割: 入力プロンプトでの音声入力（ディクテーション）を組み立てる React フック。
// 設定（settings.voiceModel、general.voice.*）と Config から、録音・文字起こし・整形（refine）・
// ストリーミング接続などの具体的な実装を選んで、汎用フック useVoiceInput（./use-voice-input.ts）に注入する。
// 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx、packages/cli/src/ui/opentui/input-prompt.tsx。
// 実装の部品は packages/cli/src/ui/voice/ 配下（録音: voice-recorder.ts、文字起こし: voice-transcriber.ts、
// 整形: voice-refine.ts、リアルタイム ASR: qwen-asr-realtime-session.ts / voice-stream-session.ts）。

// 【補足】usePromptVoiceInput の引数。buffer は入力欄のテキストバッファのうち text と insert だけを使う
// （`Pick<TextBuffer, ...>` で必要部分に限定）。voiceMicWarnedStatusRef はマイク権限の警告を
// セッション中 1 回に抑えるための、呼び出し側が保持する ref。
export interface PromptVoiceInputOptions {
  config?: Config;
  settings?: LoadedSettings;
  buffer: Pick<TextBuffer, 'text' | 'insert'>;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
  onSubmit: (text: string) => void;
  voiceMicWarnedStatusRef?: RefObject<MicrophonePermission | null>;
}

export function usePromptVoiceInput({
  config,
  settings,
  buffer,
  addItem,
  onSubmit,
  voiceMicWarnedStatusRef: sessionVoiceMicWarnedStatusRef,
}: PromptVoiceInputOptions): ReturnType<typeof useVoiceInput> {
  // 【補足】音声モデル名は前後の空白を除去し、空文字なら未設定（undefined）とみなす。
  // 音声入力は「general.voice.enabled が true」かつ「Config とモデルがある」場合のみ有効。
  // モードは 'tap'（押して開始・もう一度押して終了）か、既定の 'hold'（押している間だけ録音）。
  const rawVoiceModel = settings?.merged.voiceModel;
  const voiceModel =
    typeof rawVoiceModel === 'string' && rawVoiceModel.trim().length > 0
      ? rawVoiceModel.trim()
      : undefined;
  const voiceEnabled = Boolean(
    config && settings?.merged.general?.voice?.enabled === true && voiceModel,
  );
  const voiceMode =
    settings?.merged.general?.voice?.mode === 'tap' ? 'tap' : 'hold';
  const transcribeVoice = useCallback<VoiceTranscriber>(
    (audio, { voiceModel }) =>
      transcribeVoiceAudio(audio, {
        config: config!,
        settings: settings!,
        voiceModel,
      }),
    [config, settings],
  );
  // Refine the transcript with the fast model before inserting. On by default,
  // but skipped when the user opted out or no fast model is configured.
  // 挿入前に、高速モデル（fast model）で文字起こし結果を整える。既定で有効だが、ユーザーが
  // 無効化した場合や fast model が設定されていない場合はスキップする。
  const voiceRefineEnabled =
    settings?.merged.general?.voice?.refineTranscript !== false &&
    config?.getFastModel?.() != null;
  const refineVoice = useCallback(
    (raw: string, signal: AbortSignal) =>
      refineVoiceTranscript(config!, raw, signal),
    [config],
  );
  const localVoiceMicWarnedStatusRef = useRef<MicrophonePermission | null>(
    null,
  );
  // Falls back to a local ref only when no session-scoped ref is supplied; the
  // session ref keeps the notice to once per run across InputPrompt remounts.
  // セッション単位の ref が渡されない場合に限りローカルの ref を使う。セッションの ref なら、
  // InputPrompt が再マウントされても通知は 1 回の実行につき 1 回に保たれる。
  const voiceMicWarnedStatusRef =
    sessionVoiceMicWarnedStatusRef ?? localVoiceMicWarnedStatusRef;
  const voiceRecorderRef = useRef<ReturnType<
    typeof createVoiceRecorder
  > | null>(null);
  // 【補足】録音器（recorder）は初回利用時に生成して ref に保持する遅延初期化。`??=` は
  // 「左辺が null/undefined のときだけ代入」する演算子（Null 合体代入）。
  // warmupVoice は録音開始を速くするための事前準備で、失敗しても無視する。
  const getVoiceRecorder = useCallback(() => {
    voiceRecorderRef.current ??= createVoiceRecorder();
    return voiceRecorderRef.current;
  }, []);
  const warmupVoice = useCallback(() => {
    const recorder = getVoiceRecorder();
    void Promise.resolve(recorder.warmup?.()).catch(() => {});
  }, [getVoiceRecorder]);
  // Runs when a recording starts, not on warmup: users who never dictate
  // should not be told about microphone access on every startup.
  // ウォームアップ時ではなく録音開始時に実行する: 音声入力を使わないユーザーに、
  // 起動のたびにマイクのアクセス許可について知らせるべきではないため。
  const checkVoiceMicPermission = useCallback(() => {
    const recorder = getVoiceRecorder();
    void Promise.resolve(recorder.microphoneStatus?.())
      .then((status) => {
        if (voiceMicWarnedStatusRef.current === status) {
          return;
        }
        if (status === 'denied') {
          voiceMicWarnedStatusRef.current = status;
          addItem?.(
            {
              type: 'error',
              text: t(
                'Microphone access is denied. Enable it for your terminal in System Settings → Privacy & Security → Microphone, then restart voice dictation.',
              ),
            },
            Date.now(),
          );
        } else if (status === 'prompt') {
          // notDetermined: macOS raises the permission dialog on first capture,
          // so that first recording can come back empty. Tell the user once
          // instead of letting it look like a silent no-op.
          // 未決定（notDetermined）: macOS は最初の録音時に許可ダイアログを出すので、その最初の録音は
          // 空で返ってくることがある。何も起きなかったように見せず、一度だけユーザーに伝える。
          voiceMicWarnedStatusRef.current = status;
          addItem?.(
            {
              type: 'info',
              text: t(
                'Voice dictation needs microphone access. macOS will ask the first time you record — approve it, then start again. Your first recording may be empty while the dialog is open.',
              ),
            },
            Date.now(),
          );
        }
      })
      .catch(() => {});
  }, [getVoiceRecorder, addItem, voiceMicWarnedStatusRef]);
  // 【補足】ストリーミング対応モデルなら、録音しながら途中結果（interim）を受け取るリアルタイム接続を使う。
  // openVoiceStreamSession の流れ:
  // 1. 設定から接続先などのストリーム設定を解決する
  // 2. 接続先 URL がネットワーク的に許可されているか検査する（assertVoiceBaseUrlNetworkAllowed）
  // 3. トランスポート種別に応じて Qwen ASR リアルタイム／汎用ストリームを、再試行付きで開く
  // 4. finish() をラップし、ASR が文脈として渡したキーワード（keyterms）をそのまま返しただけの
  //    「エコー」結果なら空文字にする（無音時にモデルが文脈を復唱してしまう現象への対策）
  const voiceStreaming = voiceModel ? isStreamingVoiceModel(voiceModel) : false;
  const openVoiceStreamSession = useCallback(
    (callbacks: {
      onInterim: (text: string) => void;
      onError?: (error: Error) => void;
    }) => {
      if (!voiceModel) {
        return Promise.reject(new Error('No voice model selected.'));
      }
      const streamConfig = resolveVoiceStreamConfig({
        config: config!,
        settings: settings!,
        voiceModel,
      });
      return assertVoiceBaseUrlNetworkAllowed(streamConfig)
        .then(() =>
          openVoiceStreamWithRetry(() =>
            streamConfig.transport === 'qwen-asr-realtime'
              ? openQwenAsrRealtimeStream(streamConfig, callbacks)
              : openVoiceStream(streamConfig, callbacks),
          ),
        )
        .then((session) => ({
          ...session,
          finish: async () => {
            const transcript = await session.finish();
            return isKeytermEcho(transcript, streamConfig.keytermsContext)
              ? ''
              : transcript;
          },
        }));
    },
    [config, settings, voiceModel],
  );
  return useVoiceInput({
    enabled: voiceEnabled,
    mode: voiceMode,
    voiceModel,
    buffer,
    addItem,
    createRecorder: getVoiceRecorder,
    transcribe: transcribeVoice,
    refine: voiceRefineEnabled ? refineVoice : undefined,
    onSubmit,
    warmup: warmupVoice,
    checkMicrophonePermission: checkVoiceMicPermission,
    streaming: voiceStreaming,
    openStream: voiceStreaming ? openVoiceStreamSession : undefined,
  });
}
