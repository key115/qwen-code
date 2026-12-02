/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  RecordedVoiceAudio,
  VoiceRecorder,
  VoiceRecorderStartOptions,
} from '../hooks/use-voice-input.js';

// 【補足】このファイルの役割: 音声処理ツール SoX（`sox -d` で既定の録音デバイスから入力）を子プロセスで起動し、
// 一時ディレクトリの WAV ファイル（16kHz・モノラル・16bit）に録音する VoiceRecorder 実装。
// voice-recorder.ts の createVoiceRecorder() がネイティブ録音の次のフォールバックとして使う（全 OS 共通）。
// arecord 版と違い、SoX の silence エフェクトで無音による自動停止に対応する。

// SoX `silence` effect: stop after 2.0s below 3% amplitude (matches CC).
// SoX の `silence` エフェクト: 振幅 3% 未満が 2.0 秒続いたら停止する（CC に合わせた値）。
// 【補足】引数の意味: 前半 `1 0.1 3%` = 3% を超える音が 0.1 秒続くまで先頭の無音を捨てる、
// 後半 `1 2.0 3%` = 3% 未満が 2.0 秒続いたら録音を終える。【推測】CC は Claude Code を指す。
const SILENCE_EFFECT_ARGS = ['silence', '1', '0.1', '3%', '1', '2.0', '3%'];
const MAX_STDERR_LENGTH = 4096;

// 【補足】上の MAX_STDERR_LENGTH は stderr の保持上限（文字数）。長時間録音でメモリを使いすぎないよう、エラー表示用に先頭だけ残す。
// toSoxError: spawn の ENOENT（sox コマンドが無い）をインストールを促すメッセージに変換する。
function toSoxError(error: Error): Error {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    return new Error(
      'SoX is not installed or not on PATH. Install SoX and try again.',
    );
  }
  return error;
}

function formatSoxExitError(code: number | null, stderr: string): Error {
  const detail = stderr.trim();
  return new Error(
    `Voice recorder failed with exit code ${code ?? 'unknown'}${
      detail ? `: ${detail}` : ''
    }.`,
  );
}

// 【補足】状態: spawnError = 起動失敗の例外（stop() で再送出）、stopRequested = stop() による停止要求中か
// （自発的な終了＝無音検出と区別するため）、onAutoStop = 無音で自動停止したときに呼ぶコールバック、
// その他は arecord-recorder.ts と同様（子プロセス・録音先・終了結果・終了待ち Promise・stderr）。
class SoxRecorder implements VoiceRecorder {
  private child: ChildProcess | null = null;
  private tmpDir: string | null = null;
  private filePath: string | null = null;
  private spawnError: Error | null = null;
  private stopRequested = false;
  private onAutoStop: (() => void) | null = null;
  private closeResult: {
    code: number | null;
    signal: NodeJS.Signals | null;
  } | null = null;
  private stderr = '';
  private closePromise: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;

  private async cleanup(): Promise<void> {
    const tmpDir = this.tmpDir;
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
    this.child = null;
    this.tmpDir = null;
    this.filePath = null;
    this.spawnError = null;
    this.stopRequested = false;
    this.onAutoStop = null;
    this.closeResult = null;
    this.closePromise = null;
    this.stderr = '';
  }

  async start(options: VoiceRecorderStartOptions = {}): Promise<void> {
    this.stopRequested = false;
    this.onAutoStop = options.onAutoStop ?? null;
    this.tmpDir = await mkdtemp(path.join(tmpdir(), 'qwen-voice-'));
    this.filePath = path.join(this.tmpDir, 'recording.wav');
    this.child = spawn('sox', [
      '-d',
      '-r',
      '16000',
      '-c',
      '1',
      '-b',
      '16',
      this.filePath,
      ...(options.silenceDetection ? SILENCE_EFFECT_ARGS : []),
    ]);
    const child = this.child;
    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderr.length < MAX_STDERR_LENGTH) {
        this.stderr = (this.stderr + chunk.toString()).slice(
          0,
          MAX_STDERR_LENGTH,
        );
      }
    });
    this.closePromise = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        this.closeResult = { code, signal };
        // SoX exited on its own with a clean status while we were still
        // recording => the silence effect fired. Notify the hook to finalize.
        //
        // 日本語
        // 録音中に SoX が正常終了ステータスで自ら終了した => silence エフェクトが発動した。
        // フック（use-voice-input）に通知して確定処理をさせる。
        if (!this.stopRequested && code === 0 && this.onAutoStop) {
          this.onAutoStop();
        }
        resolve(this.closeResult);
      });
    });

    try {
      // 【補足】プロセスが起動できた（'spawn' イベント）時点で start() 完了。起動自体の失敗は 'error' イベントで届く。
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', (error: Error) => {
          this.spawnError = toSoxError(error);
          reject(this.spawnError);
        });
      });
    } catch (error) {
      await this.cleanup();
      throw error;
    }
  }

  // 【補足】まだ動いていれば SIGINT で止め、終了を待って WAV を読む。既に（無音検出で）終了済みなら
  // closeResult がセット済みなので kill せずにそのまま読む。異常終了・空ファイルはエラー。finally で必ず後片付け。
  async stop(): Promise<RecordedVoiceAudio> {
    if (!this.child || !this.tmpDir || !this.filePath) {
      throw new Error('Voice recorder was not started.');
    }
    this.stopRequested = true;
    const child = this.child;
    const filePath = this.filePath;
    const closePromise = this.closePromise;

    try {
      if (this.spawnError) {
        throw this.spawnError;
      }

      if (!this.closeResult) {
        child.kill('SIGINT');
      }

      const closeResult =
        this.closeResult ?? (closePromise ? await closePromise : null);
      if (
        closeResult &&
        closeResult.code !== 0 &&
        closeResult.signal !== 'SIGINT'
      ) {
        throw formatSoxExitError(closeResult.code, this.stderr);
      }

      const data = await readFile(filePath);
      if (data.byteLength === 0) {
        throw new Error('Voice recorder produced empty audio.');
      }

      return {
        data,
        mimeType: 'audio/wav',
      };
    } finally {
      await this.cleanup();
    }
  }
}

export function createSoxRecorder(): VoiceRecorder {
  return new SoxRecorder();
}
