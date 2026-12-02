/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_extract_audio` ツールの実装。動画から ffmpeg で映像ストリームを捨て、
// 音声トラックだけを WAV/MP3/M4A として取り出す。既定は 16kHz モノラル WAV で、ASR（音声認識）ツール
// omni_transcribe_audio（transcribe-audio.ts）にそのまま渡せる形。視覚情報をすべて失う表現変換なので、
// 技術的に可逆な WAV 出力でも開示テキストが必須。
// 共通基盤は media-policy-tool.ts、ffmpeg/ffprobe は packages/core/src/omni/ffmpeg.ts。登録は config.ts。

import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MediaPolicyToolDescriptor,
  ToolInvocation,
  ToolResult,
} from '../../../tools/tools.js';
import { Kind } from '../../../tools/tools.js';
import { ToolNames } from '../../../tools/tool-names.js';
import { probeMediaMetadata, runFfmpeg } from '../../ffmpeg.js';
import {
  assertMediaPolicyIo,
  BaseMediaPolicyTool,
  ffmpegFailureMessage,
  BaseMediaPolicyToolInvocation,
  describeChannels,
  formatBytesShort,
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  mediaPolicyToolSuccess,
  policyOutputFileName,
  resolvePolicyToolTimeoutMs,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';

export const OMNI_EXTRACT_AUDIO_TOOL_NAME = ToolNames.OMNI_EXTRACT_AUDIO;

/** Fixed-call default parameters (mapping doc §6.1): 16 kHz mono WAV is
 * the ASR-recommended input shape, chaining into omni_transcribe_audio.
 * （固定呼び出し時の既定パラメータ（マッピング文書 §6.1）: 16kHz モノラル WAV は ASR が推奨する入力形式で、
 * omni_transcribe_audio へそのまま連鎖できる。） */
export const EXTRACT_AUDIO_DEFAULTS = {
  format: 'wav',
  sampleRateHz: 16_000,
  channels: 1,
  bitrateKbps: 64,
} as const;

// 【補足】出力形式ごとの情報（clip-audio.ts と同じ構造）: 拡張子、MIME、ラベル、コーデック引数の生成関数。
interface OutputFormat {
  /** Output extension, with the leading dot. （先頭のドットを含む出力拡張子。） */
  extension: string;
  mimeType: string;
  label: string;
  /** Codec args; lossy formats consume the bit rate. （コーデック引数。非可逆形式だけがビットレートを使う。） */
  codecArgs(bitrateKbps: number): string[];
}

// 【補足】wav は 16bit PCM（pcm_s16le）、mp3 は libmp3lame、m4a は AAC でエンコードする。
const OUTPUT_FORMATS: Record<string, OutputFormat> = {
  wav: {
    extension: '.wav',
    mimeType: 'audio/wav',
    label: 'WAV',
    codecArgs: () => ['-c:a', 'pcm_s16le'],
  },
  mp3: {
    extension: '.mp3',
    mimeType: 'audio/mpeg',
    label: 'MP3',
    codecArgs: (kbps) => ['-c:a', 'libmp3lame', '-b:a', `${kbps}k`],
  },
  m4a: {
    extension: '.m4a',
    mimeType: 'audio/mp4',
    label: 'M4A',
    codecArgs: (kbps) => ['-c:a', 'aac', '-b:a', `${kbps}k`],
  },
};

// 【補足】ツール引数の型。どれも省略時は EXTRACT_AUDIO_DEFAULTS が使われる。
export interface ExtractAudioParams extends MediaPolicyIoParams {
  /** Output container/codec: wav (PCM), mp3, or m4a (AAC). （出力コンテナ/コーデック: wav（PCM）、mp3、m4a（AAC）。） */
  format?: 'wav' | 'mp3' | 'm4a';
  /** Output sample rate in Hz. （出力サンプルレート（Hz）。） */
  sampleRateHz?: number;
  /** Output channel count. （出力チャンネル数。） */
  channels?: number;
  /** Output bit rate in kbit/s (mp3/m4a only; wav is PCM). （出力ビットレート kbit/s（mp3/m4a のみ。wav は PCM）。） */
  bitrateKbps?: number;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  format: {
    type: 'string',
    enum: ['wav', 'mp3', 'm4a'],
    description:
      "Output format: 'wav' (16-bit PCM), 'mp3', or 'm4a' (AAC). Default 'wav'.",
  },
  sampleRateHz: {
    type: 'number',
    description: 'Output sample rate in Hz. Default 16000.',
    minimum: 8000,
  },
  channels: {
    type: 'number',
    description: 'Output channel count. Default 1 (mono).',
    minimum: 1,
    maximum: 2,
  },
  bitrateKbps: {
    type: 'number',
    description:
      'Output bit rate in kbit/s for mp3/m4a (ignored for wav). Default 64.',
    minimum: 8,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['video'],
  outputs: [
    {
      kind: 'media',
      // One spec, three possible containers: the orchestrator matches the
      // recognized mime against this list (mapping doc §6.1).
      //
      // 日本語
      // 1 つの仕様で 3 種類のコンテナがありうる: オーケストレーターは認識した MIME をこのリストと照合する
      // （マッピング文書 §6.1）。
      mimeTypes: ['audio/wav', 'audio/mpeg', 'audio/mp4'],
      required: true,
      lossy: true,
    },
    { kind: 'text', role: 'disclosure', required: true },
  ],
  settingsSchema: {
    type: 'object',
    properties: TUNABLE_SCHEMA_PROPERTIES,
    additionalProperties: false,
  },
};

// 【補足】1 回の音声抽出呼び出し。OmniExtractAudioTool.createInvocation() で生成される。
class ExtractAudioInvocation extends BaseMediaPolicyToolInvocation<ExtractAudioParams> {
  constructor(
    params: ExtractAudioParams,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const format = this.params.format ?? EXTRACT_AUDIO_DEFAULTS.format;
    return `Extract ${format.toUpperCase()} audio track from ${path.basename(this.params.inputPath)}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const format = this.params.format ?? EXTRACT_AUDIO_DEFAULTS.format;
    const sampleRateHz =
      this.params.sampleRateHz ?? EXTRACT_AUDIO_DEFAULTS.sampleRateHz;
    const channels = this.params.channels ?? EXTRACT_AUDIO_DEFAULTS.channels;
    const bitrateKbps =
      this.params.bitrateKbps ?? EXTRACT_AUDIO_DEFAULTS.bitrateKbps;
    const output = OUTPUT_FORMATS[format];
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'video',
        signal,
      );

      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'audio',
        extension: output.extension,
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      const run = await runFfmpeg(
        [
          '-y',
          '-i',
          this.params.inputPath,
          // Drop the video stream entirely — the audio track is the output.
          // （映像ストリームは丸ごと捨てる — 出力は音声トラックである。）
          '-vn',
          ...output.codecArgs(bitrateKbps),
          '-ar',
          String(sampleRateHz),
          '-ac',
          String(channels),
          outputPath,
        ],
        { signal, timeoutMs: this.timeoutMs },
      );
      // 【補足】runFfmpeg は reject しないため、中断 → 終了コードの順で明示的に確認する。
      // 音声トラックが無い動画は ffmpeg が非 0 で終了し、ここで失敗として返る。
      if (signal.aborted) {
        return mediaPolicyToolError('audio extraction aborted');
      }
      if (run.code !== 0) {
        return mediaPolicyToolError(
          ffmpegFailureMessage(
            run,
            'extracting audio from',
            this.params.inputPath,
          ),
        );
      }

      // 【補足】開示テキスト（中国語）の例: 「原视频 600s/120MB → 音轨 WAV/16kHz 单声道，视觉信息全部丢弃」
      // （元動画 → 音声トラック、視覚情報はすべて破棄）。
      const outputSizeBytes = (await fs.stat(outputPath)).size;
      const originalDuration =
        probe.durationMs !== undefined
          ? `${Math.round(probe.durationMs / 1000)}s/`
          : '';
      const disclosure = `原视频 ${originalDuration}${formatBytesShort(inputSizeBytes)} → 音轨 ${output.label}/${Math.round(sampleRateHz / 1000)}kHz${describeChannels(channels)}，视觉信息全部丢弃`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'audio',
        title: 'Extracted audio track',
        mimeType: output.mimeType,
        sizeBytes: outputSizeBytes,
        disclosure,
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_extract_audio` — audio-track extraction from video (ffmpeg):
 * drop the video stream and re-encode the audio as WAV/MP3/M4A (mapping
 * doc §6.1). The representation change — the visual channel is discarded
 * — makes this lossy by definition, so the disclosure obligation applies
 * even to the technically-lossless WAV output.
 *
 * 日本語
 * `omni_extract_audio` — 動画からの音声トラック抽出（ffmpeg）: 映像ストリームを捨て、音声を WAV/MP3/M4A に
 * 再エンコードする（マッピング文書 §6.1）。表現の変換 — 視覚チャンネルが捨てられる — により定義上非可逆
 * なので、技術的には可逆な WAV 出力であっても開示義務が適用される。
 */
export class OmniExtractAudioTool extends BaseMediaPolicyTool<ExtractAudioParams> {
  constructor(config: MediaPolicyToolConfigView) {
    super(
      OMNI_EXTRACT_AUDIO_TOOL_NAME,
      'ExtractAudio',
      'Extracts the audio track from a video into WAV/MP3/M4A, discarding the visual stream, with a disclosure of the loss.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          ...MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
          ...TUNABLE_SCHEMA_PROPERTIES,
        },
        required: ['outputDir'],
        additionalProperties: false,
      },
      config,
    );
  }

  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return DESCRIPTOR;
  }

  // 【補足】呼び出しごとにタイムアウトを解決して Invocation を作る。
  protected createInvocation(
    params: ExtractAudioParams,
  ): ToolInvocation<ExtractAudioParams, ToolResult> {
    return new ExtractAudioInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
