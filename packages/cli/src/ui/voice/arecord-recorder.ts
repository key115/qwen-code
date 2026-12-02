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

// arecord has no built-in silence trigger, so silenceDetection is ignored —
// recording runs until stop(). On WSL/headless Linux the binary exists but
// open() fails because there is no ALSA card; we probe by spawning and racing
// a short timer: still alive after the grace window => the device opened.
//
// 日本語
// arecord には無音で止める機能が無いため silenceDetection は無視され、録音は stop() まで続く。
// WSL やヘッドレスの Linux では実行ファイルはあっても ALSA のサウンドカードが無く open() に失敗する。
// そこで起動して短いタイマーと競争させて確かめる: 猶予時間を過ぎても生きていればデバイスを開けたとみなす。
//
// 【補足】このファイルの役割: Linux の ALSA 付属コマンド `arecord` を子プロセスとして起動し、
// 一時ディレクトリの WAV ファイル（16kHz・モノラル・16bit）に録音する VoiceRecorder 実装。
// voice-recorder.ts の createVoiceRecorder() が Linux でのみ最後のフォールバックとして使う。
const DEVICE_OPEN_GRACE_MS = 200;

// 【補足】spawn の ENOENT（実行ファイルが見つからない）を、インストール方法を示すメッセージに置き換える。
function toArecordError(error: Error): Error {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    return new Error(
      'arecord is not installed or not on PATH. Install alsa-utils and try again.',
    );
  }
  return error;
}

// 【補足】状態: child = 録音中の arecord プロセス、tmpDir/filePath = 録音先、
// closeResult = プロセス終了時の終了コード/シグナル（終了済みかの判定にも使う）、closePromise = 終了を待つ Promise。
class ArecordRecorder implements VoiceRecorder {
  private child: ChildProcess | null = null;
  private tmpDir: string | null = null;
  private filePath: string | null = null;
  private closeResult: {
    code: number | null;
    signal: NodeJS.Signals | null;
  } | null = null;
  private closePromise: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }> | null = null;

  // 【補足】一時ディレクトリを削除し、状態をすべて初期化する（録音の成否にかかわらず stop()/start() 失敗時に呼ぶ）。
  private async cleanup(): Promise<void> {
    const tmpDir = this.tmpDir;
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
    this.child = null;
    this.tmpDir = null;
    this.filePath = null;
    this.closeResult = null;
    this.closePromise = null;
  }

  // 【補足】引数名の先頭 `_` は「未使用」を示す慣習（オプションは受け取るが使わない）。
  // 起動後、猶予時間（200ms）内に error / close が来たら失敗として reject、来なければ成功とみなす。
  // settled フラグで「最初に起きた 1 つのイベントだけで決着させる」ようにしている。
  async start(_options: VoiceRecorderStartOptions = {}): Promise<void> {
    this.tmpDir = await mkdtemp(path.join(tmpdir(), 'qwen-voice-'));
    this.filePath = path.join(this.tmpDir, 'recording.wav');
    const child = spawn('arecord', [
      '-q',
      '-f',
      'S16_LE',
      '-r',
      '16000',
      '-c',
      '1',
      '-t',
      'wav',
      this.filePath,
    ]);
    this.child = child;

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    this.closePromise = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        this.closeResult = { code, signal };
        resolve(this.closeResult);
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const grace = setTimeout(() => {
          // Process is still alive after the grace window: it opened the device.
          // 猶予時間を過ぎてもプロセスが生きている: デバイスを開けた。
          settled = true;
          resolve();
        }, DEVICE_OPEN_GRACE_MS);

        child.once('error', (error: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(grace);
          reject(toArecordError(error));
        });
        child.once('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(grace);
          const detail = stderr.trim();
          reject(
            new Error(
              `arecord could not open an audio device (exit code ${code ?? 'unknown'})${
                detail ? `: ${detail}` : ''
              }.`,
            ),
          );
        });
      });
    } catch (error) {
      await this.cleanup();
      throw error;
    }
  }

  // 【補足】SIGINT（Ctrl+C 相当）を送って arecord に WAV ヘッダーを確定させて終了させ、終了を待ってファイルを読む。
  // SIGINT 以外の理由で異常終了していた場合や、ファイルが空の場合はエラー。finally で必ず一時ファイルを片付ける。
  async stop(): Promise<RecordedVoiceAudio> {
    if (!this.child || !this.tmpDir || !this.filePath) {
      throw new Error('Voice recorder was not started.');
    }
    const child = this.child;
    const filePath = this.filePath;
    const closePromise = this.closePromise;

    try {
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
        throw new Error(
          `Voice recorder failed with exit code ${closeResult.code ?? 'unknown'}.`,
        );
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

export function createArecordRecorder(): VoiceRecorder {
  return new ArecordRecorder();
}
