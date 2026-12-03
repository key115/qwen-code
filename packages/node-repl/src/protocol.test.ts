/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: protocol.ts の encodeFrame()（メッセージ → 改行終端の JSON 1 行）と
// FrameDecoder（受信バイト列 → メッセージ）の単体テスト。kernel-manager.ts はカーネル子プロセスと
// 標準入出力（stdio）越しにこの形式（NDJSON）で通信するので、
// - チャンクの区切りがどこで来ても正しく復元できること（ストリームは任意位置で分割されうる）
// - 壊れた行・上限超過があっても通信全体が止まらず回復できること
// - MAX_FRAME_BYTES の境界でエンコード側とデコード側の判定が一致すること
// を検証する。
import { describe, expect, it } from 'vitest';
import { encodeFrame, FrameDecoder, MAX_FRAME_BYTES } from './protocol.js';

// 【補足】デコーダが取り出したフレームとエラーを配列に溜めるテスト用ヘルパー。
// FrameDecoder はコンストラクタでコールバック 2 つ（フレーム受信時・エラー時）を受け取る設計。
function collect(): {
  frames: unknown[];
  errors: Error[];
  decoder: FrameDecoder;
} {
  const frames: unknown[] = [];
  const errors: Error[] = [];
  const decoder = new FrameDecoder(
    (frame) => frames.push(frame),
    (error) => errors.push(error),
  );
  return { frames, errors, decoder };
}

describe('encodeFrame', () => {
  // 【補足】出力は改行で終わる 1 行の JSON で、途中に改行を含まない（NDJSON の 1 フレーム）。
  it('produces a single newline-terminated JSON line', () => {
    const encoded = encodeFrame({ type: 'ready', generation: 1 });
    expect(encoded.endsWith('\n')).toBe(true);
    expect(encoded.indexOf('\n')).toBe(encoded.length - 1);
    expect(JSON.parse(encoded)).toEqual({ type: 'ready', generation: 1 });
  });

  // 【補足】上限を超えるフレームは送信せずに例外にする（受信側で拒否されるものを送らない）。
  it('rejects frames above MAX_FRAME_BYTES instead of emitting them', () => {
    const big = { type: 'write', text: 'x'.repeat(MAX_FRAME_BYTES) };
    expect(() => encodeFrame(big)).toThrow(/exceeds/);
  });

  // 【補足】エンコード側が受け入れた最大サイズのフレームを、デコード側が拒否してしまう
  // 「境界の食い違い」がないことを確認する（往復テスト, round-trip）。
  it('every frame encodeFrame accepts is decodable (boundary round-trip)', () => {
    // Largest accepted frame: encoded line + '\n' == MAX_FRAME_BYTES exactly.
    // （受け入れ可能な最大フレーム: JSON 行 ＋ 改行 1 バイトがちょうど MAX_FRAME_BYTES）
    const overhead = JSON.stringify({ type: 'write', text: '' }).length;
    const text = 'x'.repeat(MAX_FRAME_BYTES - overhead - 1);
    const encoded = encodeFrame({ type: 'write', text });
    expect(Buffer.byteLength(encoded, 'utf8')).toBe(MAX_FRAME_BYTES);
    const { frames, errors, decoder } = collect();
    decoder.push(encoded);
    expect(errors).toEqual([]);
    expect(frames).toHaveLength(1);
    // One byte more must be rejected at encode time, not at decode time.
    // （1 バイトでも超えたら、デコード時ではなくエンコード（送信）時点で拒否されなければならない）
    expect(() => encodeFrame({ type: 'write', text: `${text}x` })).toThrow(
      /exceeds/,
    );
  });
});

describe('FrameDecoder', () => {
  it('decodes a complete frame', () => {
    const { frames, errors, decoder } = collect();
    decoder.push('{"type":"ready","generation":3}\n');
    expect(frames).toEqual([{ type: 'ready', generation: 3 }]);
    expect(errors).toHaveLength(0);
  });

  // 【補足】1 文字ずつ push して、どこでチャンクが切れても 1 フレームに組み立て直せることを確認する。
  it('reassembles frames split across arbitrary chunk boundaries', () => {
    const { frames, errors, decoder } = collect();
    const line = encodeFrame({ type: 'write', execId: 'e1', text: 'hello' });
    for (const ch of line) decoder.push(ch);
    expect(frames).toEqual([{ type: 'write', execId: 'e1', text: 'hello' }]);
    expect(errors).toHaveLength(0);
  });

  it('decodes multiple frames arriving in one chunk', () => {
    const { frames, decoder } = collect();
    decoder.push(
      encodeFrame({ type: 'a' as string }) + encodeFrame({ type: 'b' }),
    );
    expect(frames).toEqual([{ type: 'a' }, { type: 'b' }]);
  });

  it('survives multi-byte UTF-8 characters split across chunks', () => {
    const { frames, errors, decoder } = collect();
    const line = Buffer.from(
      encodeFrame({ type: 'write', text: '你好，世界' }),
      'utf8',
    );
    // Split in the middle of a CJK character (3-byte sequences).
    // （UTF-8 で 3 バイトになる CJK 文字の途中で分割する。素朴に Buffer を文字列化すると文字化けするが、
    //   FrameDecoder は StringDecoder で次のチャンクまで不完全なバイトを保持するので正しく復元できる）
    const splitAt = line.indexOf(Buffer.from('好', 'utf8')[0]!) + 1;
    decoder.push(line.subarray(0, splitAt));
    decoder.push(line.subarray(splitAt));
    expect(errors).toHaveLength(0);
    expect(frames).toEqual([{ type: 'write', text: '你好，世界' }]);
  });

  // 【補足】JSON として解釈できない行はエラーとして通知するだけで、後続の正しい行は処理を続ける。
  it('reports undecodable lines as protocol errors and keeps going', () => {
    const { frames, errors, decoder } = collect();
    decoder.push('this is not json\n{"type":"ok"}\n');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/undecodable/);
    expect(frames).toEqual([{ type: 'ok' }]);
  });

  // 【補足】JSON としては正しくても、文字列の type を持つオブジェクトでなければメッセージとして扱わない。
  it('reports frames without a string "type" as protocol errors', () => {
    const { frames, errors, decoder } = collect();
    decoder.push('{"no_type":true}\n[1,2,3]\n"str"\n');
    expect(errors).toHaveLength(3);
    expect(frames).toHaveLength(0);
  });

  // 【補足】改行が来ないまま MAX_FRAME_BYTES を超えたら、エラーを通知してバッファを捨てる（メモリ枯渇防止）。
  // その後に届いた正常なフレームは処理できる（回復できる）ことも確認する。
  it('reports an unterminated oversize stream and clears the buffer', () => {
    const { frames, errors, decoder } = collect();
    const chunk = 'x'.repeat(1024 * 1024);
    for (let pushed = 0; pushed <= MAX_FRAME_BYTES; pushed += chunk.length) {
      decoder.push(chunk);
    }
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]!.message).toMatch(/exceeded/);
    decoder.push('{"type":"recovered"}\n');
    expect(frames).toEqual([{ type: 'recovered' }]);
  });

  // 【補足】空行・空白だけの行は無視し、エラーにもしない。
  it('ignores blank lines', () => {
    const { frames, errors, decoder } = collect();
    decoder.push('\n  \n{"type":"ok"}\n\n');
    expect(frames).toEqual([{ type: 'ok' }]);
    expect(errors).toHaveLength(0);
  });
});

// 【補足】フレームの取りこぼし・重複がないこと（整合性）を検証するグループ。
describe('FrameDecoder frame integrity', () => {
  const frame = (id: string) => `${JSON.stringify({ type: 'x', id })}\n`;

  it('recovers buffered frames after a frame handler throws mid-drain', () => {
    const seen: string[] = [];
    const decoder = new FrameDecoder(
      (f) => {
        const id = (f as { id: string }).id;
        seen.push(id);
        if (id === 'a') throw new Error('handler boom');
      },
      () => {},
    );
    // The throw unwinds push() with b/c/d still buffered.
    // （ハンドラーの例外で push() が途中で抜け、b/c/d はバッファに残ったままになる）
    expect(() =>
      decoder.push(frame('a') + frame('b') + frame('c') + frame('d')),
    ).toThrow(/handler boom/);
    // The next push must rescan from the start and deliver them, not skip them.
    // （次の push ではバッファの先頭から読み直し、b/c/d を読み飛ばさずに配信しなければならない）
    decoder.push(frame('e'));
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('does not duplicate frames on the normal path', () => {
    const seen: string[] = [];
    const decoder = new FrameDecoder(
      (f) => seen.push((f as { id: string }).id),
      () => {},
    );
    decoder.push(frame('1') + frame('2'));
    decoder.push(frame('3'));
    expect(seen).toEqual(['1', '2', '3']);
  });

  it('keeps working after an unterminated oversize stream resets it', () => {
    const seen: string[] = [];
    const errors: string[] = [];
    const decoder = new FrameDecoder(
      (f) => seen.push((f as { id: string }).id),
      (e) => errors.push(e.message),
    );
    decoder.push('x'.repeat(MAX_FRAME_BYTES + 10));
    expect(errors.some((m) => /without a terminator/.test(m))).toBe(true);
    decoder.push(frame('after-overflow'));
    expect(seen).toEqual(['after-overflow']);
  });
});
