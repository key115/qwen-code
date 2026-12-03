/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リアルタイム音声モデルから届く音声（PCM16、24kHz、モノラル）を
// 途切れなく再生する PcmPlayer（live/pcm-player.ts）のテスト。PcmPlayer は Web Audio API の
// AudioBufferSourceNode をフレームごとに作り、音声クロック（AudioContext.currentTime）上で
// 前のフレームの終わりちょうどに次を開始するよう予約（スケジューリング）する。
// enqueue(epoch, pcm) の epoch は「どの応答（通話内のターン）に属する音声か」を表す番号で、
// ユーザーが話を遮った（barge-in）ときに clear(epoch) でその応答の音声だけを止めるのに使う。
// 呼び出し元: live/useLiveBrowserHost.ts。テストでは AudioContext を偽物（createContext）に差し替える。
import { describe, expect, it, vi } from 'vitest';
import {
  LIVE_OUTPUT_SAMPLE_RATE,
  PcmPlayer,
  type PcmPlayerContext,
} from './pcm-player';

// 【補足】AudioContext の偽物。作られたソースノードを nodes に記録し、start/stop 等の呼び出しを検査できる。
// currentTime はテスト側で書き換えて時間経過を表現する。
function createContext() {
  const nodes: Array<{
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
    buffer: { duration: number; samples: Float32Array } | null;
  }> = [];
  const context = {
    currentTime: 0,
    destination: {},
    createBuffer: (_channels: number, length: number, rate: number) => {
      const samples = new Float32Array(length);
      return {
        duration: length / rate,
        samples,
        getChannelData: () => samples,
      };
    },
    createBufferSource: () => {
      const node = {
        start: vi.fn(),
        stop: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn(),
        onended: null,
        buffer: null,
      };
      nodes.push(node);
      return node;
    },
  };
  return { context, nodes };
}

/** `seconds` of PCM16 at the Live output rate. （Live の出力サンプルレートで `seconds` 秒分の PCM16 データを作る） */
function frame(seconds: number, value = 0): ArrayBuffer {
  const samples = Math.round(seconds * LIVE_OUTPUT_SAMPLE_RATE);
  const pcm = new Int16Array(samples).fill(value);
  return pcm.buffer;
}

function player(context: unknown): PcmPlayer {
  return new PcmPlayer(context as PcmPlayerContext);
}

describe('PcmPlayer', () => {
  // 【補足】0.5 秒 → 0.25 秒 → 0.25 秒のフレームが、前のフレームの長さぶんずらして隙間なく予約されることを検証。
  it('schedules frames back to back on the audio clock', () => {
    const { context, nodes } = createContext();
    const value = player(context);

    value.enqueue(1, frame(0.5));
    value.enqueue(1, frame(0.25));
    value.enqueue(1, frame(0.25));

    const starts = nodes.map((node) => node.start.mock.calls[0]![0] as number);
    expect(starts[1]! - starts[0]!).toBeCloseTo(0.5);
    expect(starts[2]! - starts[1]!).toBeCloseTo(0.25);
    expect(value.pending).toBe(3);
  });

  // 【補足】リトルエンディアンの 16bit 整数を 0x8000 で割って -1 以上 1 未満の浮動小数に変換することを検証。
  it('decodes little-endian PCM16 into the [-1, 1) range', () => {
    const { context, nodes } = createContext();
    const pcm = new Int16Array([0, 0x4000, -0x8000]);
    player(context).enqueue(1, pcm.buffer);

    expect([...nodes[0]!.buffer!.samples]).toEqual([0, 0.5, -1]);
  });

  // 【補足】アンダーラン（再生が追いついて待ちデータが尽きた状態）の後は、過去の予定時刻ではなく
  // 「今」を基準に再開することを検証。そうしないと遅延が積み上がり、応答がどんどん遅れて聞こえる。
  it('restarts from now after an underrun instead of piling up latency', () => {
    const { context, nodes } = createContext();
    const value = player(context);
    value.enqueue(1, frame(0.1));
    nodes[0]!.onended?.();

    // The network stalled: the clock ran far past the end of the last frame.
    // （訳）ネットワークが詰まり、音声クロックが最後のフレームの終わりをはるかに過ぎた状況。
    context.currentTime = 10;
    value.enqueue(1, frame(0.1));

    const resumed = nodes[1]!.start.mock.calls[0]![0] as number;
    expect(resumed).toBeGreaterThanOrEqual(10);
    expect(resumed).toBeLessThan(10.1);
  });

  // 【補足】ユーザーが割り込んだ（barge-in）とき、clear(1) は epoch 1 の音声だけを止め、
  // 次の応答（epoch 2）の音声は残すことを検証。
  it('drops only the interrupted call when the user barges in', () => {
    const { context, nodes } = createContext();
    const value = player(context);
    value.enqueue(1, frame(0.2));
    value.enqueue(1, frame(0.2));
    value.enqueue(2, frame(0.2));

    value.clear(1);

    expect(nodes[0]!.stop).toHaveBeenCalledOnce();
    expect(nodes[1]!.stop).toHaveBeenCalledOnce();
    expect(nodes[2]!.stop).not.toHaveBeenCalled();
    expect(value.pending).toBe(1);
  });

  // 【補足】すべて消去した後は予約時刻をリセットし、次の応答をすぐ再生し始めることを検証。
  it('starts the next answer promptly once everything was cleared', () => {
    const { context, nodes } = createContext();
    const value = player(context);
    value.enqueue(1, frame(5));
    value.clear(1);

    context.currentTime = 1;
    value.enqueue(1, frame(0.1));

    // Not after the 5 s that were dropped.
    // （訳）捨てた 5 秒分の後ではなく、すぐに始まること。
    expect(nodes[1]!.start.mock.calls[0]![0] as number).toBeLessThan(1.1);
  });

  // 【補足】出力ミュート中は新しいフレームを予約せず、再生中の音も止める。解除後は再び再生する。
  it('plays nothing while output is muted and cuts what was playing', () => {
    const { context, nodes } = createContext();
    const value = player(context);
    value.enqueue(1, frame(0.2));

    value.setMuted(true);
    value.enqueue(1, frame(0.2));

    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.stop).toHaveBeenCalledOnce();

    value.setMuted(false);
    value.enqueue(1, frame(0.2));
    expect(nodes).toHaveLength(2);
  });

  // 【補足】0 バイトや 1 バイト（1 サンプル＝2 バイトに満たない）のデータは何もしない。
  it('ignores an empty or odd trailing byte frame', () => {
    const { context, nodes } = createContext();
    const value = player(context);
    value.enqueue(1, new ArrayBuffer(0));
    value.enqueue(1, new ArrayBuffer(1));
    expect(nodes).toHaveLength(0);
  });
});
