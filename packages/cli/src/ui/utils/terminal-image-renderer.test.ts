/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  containsCmdShellMetacharacters,
  getTerminalImageRenderSupport,
  INLINE_DECODE_NEGATIVE_CACHE_BYTE_LIMIT,
  INLINE_DECODE_NEGATIVE_CACHE_LIMIT,
  MAX_INLINE_IMAGE_PIXELS,
  markKittyImageWritten,
  prepareInlineTerminalImage,
  renderTerminalImage,
  supportsKittyImageProtocol,
  TRANSMITTED_KEY_LIMIT,
  wasKittyImageWritten,
} from './terminal-image-renderer.js';
import { MAX_INLINE_IMAGE_ENCODED_LENGTH } from './inline-image-parts.js';

// 【補足】このファイルの役割: ./terminal-image-renderer.ts（端末内への PNG 画像表示）のテスト。
// 表示方式は 2 つ:
//   - Kitty グラフィックスプロトコル（Kitty / Ghostty）: 画像をエスケープシーケンスで転送し、
//     Unicode プレースホルダー文字 U+10EEEE を並べたセルに表示する。
//   - chafa（外部コマンド）: 画像を ANSI カラーのブロック文字に変換する。どの端末でも使えるフォールバック。
// テストの工夫:
//   - 本物の chafa の代わりに、一時ディレクトリに Node 製の偽 chafa スクリプトを置き PATH を差し替えて呼ばせる。
//   - 1x1 の PNG を用意し、IHDR チャンクの幅・高さ（バイト 16〜23）を書き換えて任意サイズに見せかける。
//   - vi.spyOn(Buffer, 'from') でデコード回数を数え、キャッシュが効いているかを確認する。
// 本体は packages/cli/src/ui/components/TerminalImage.tsx などから使われる。

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

// 【補足】PNG ヘッダー（IHDR）の幅・高さフィールドだけを書き換えたバッファを返す。画素データは 1x1 のままだが、
// サイズ判定ロジックはヘッダーしか読まないので、大きな画像を実際に作らずにサイズ計算を検証できる。
function pngWithSize(width: number, height: number): Buffer {
  const png = Buffer.from(PNG_1X1);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

// 【補足】表示サイズ計算のテーブル。各要素は [説明, 画像幅px, 画像高さpx, 利用可能な幅(セル),
// 利用可能な端末高さ(行, undefined なら既定上限), 期待する幅(セル), 期待する行数]。
// 1 セル ≒ 幅 8px・高さ 16px として換算し、縦横比を保ったまま幅・高さの上限に収める。
// 小さい画像は拡大しない、などの仕様を確認する。Array<[name: string, ...]> はラベル付きタプル型。
const IMAGE_SIZE_CASES: Array<
  [
    name: string,
    imageWidth: number,
    imageHeight: number,
    contentWidth: number,
    availableTerminalHeight: number | undefined,
    expectedWidth: number,
    expectedRows: number,
  ]
> = [
  ['keeps a small landscape at its natural size', 320, 160, 200, 100, 40, 10],
  ['does not round a small image up', 12, 24, 200, 100, 1, 1],
  ['caps a large landscape by width', 1600, 800, 200, 100, 72, 18],
  ['caps a large square by default height', 1600, 1600, 200, undefined, 48, 24],
  ['fits a large portrait without distortion', 800, 1600, 200, 100, 24, 24],
  ['respects a narrower terminal', 1600, 1600, 30, 100, 30, 15],
  ['respects a shorter terminal', 1600, 1600, 200, 10, 20, 10],
];

describe('terminalImageRenderer', () => {
  let tempDir: string;
  let imagePath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-image-test-'));
    // The fake renderer executables below are CommonJS scripts; scope them
    // explicitly so a "type": "module" package.json above os.tmpdir()
    // cannot flip them to ESM.
    // 下で作る偽のレンダラー実行ファイルは CommonJS スクリプトなので、os.tmpdir() より上位に
    // "type": "module" の package.json があっても ESM 扱いに変わらないよう、明示的に範囲を限定する。
    await fs.writeFile(
      path.join(tempDir, 'package.json'),
      '{"type":"commonjs"}',
    );
    imagePath = path.join(tempDir, 'pixel.png');
    await fs.writeFile(imagePath, PNG_1X1);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】Kitty 端末なら kind: 'kitty' の結果になり、転送用シーケンス（a=T: 転送して表示, f=100: PNG,
  // q=2: 応答抑制, U=1: Unicode プレースホルダー使用, c/r: 列数/行数）と、プレースホルダー行が返ることを確認。
  it('renders a Kitty virtual image with placeholder rows', () => {
    const result = renderTerminalImage({
      display: {
        type: 'terminal_image',
        filePath: imagePath,
        mimeType: 'image/png',
      },
      contentWidth: 24,
      availableTerminalHeight: 12,
      env: { TERM: 'xterm-kitty' },
      stdoutIsTTY: true,
    });

    expect(result.kind).toBe('kitty');
    if (result.kind !== 'kitty') return;
    expect(result.sequence).toContain('\u001b_Ga=T,f=100');
    expect(result.sequence).toContain('q=2,U=1');
    expect(result.sequence).toContain('c=1,r=1');
    expect(result.placeholder.lines).toHaveLength(1);
    expect(result.placeholder.lines[0]).toContain('\u{10EEEE}');
  });

  // 【補足】base64 のインライン画像（モデル応答内の画像など）も Kitty 経路で描画され、代替テキストに寸法が入ることを確認。
  it('renders bounded inline PNG data through the Kitty path', () => {
    const prepared = prepareInlineTerminalImage({
      data: PNG_1X1.toString('base64'),
      mimeType: 'image/png',
      contentWidth: 24,
      availableTerminalHeight: 12,
      env: { TERM: 'xterm-kitty' },
      stdoutIsTTY: true,
    });

    expect(prepared.fallbackText).toBe('[image: 1x1 png]');
    expect(prepared.result?.kind).toBe('kitty');
    if (prepared.result?.kind !== 'kitty') return;
    expect(prepared.result.sequence).toContain('\u001b_Ga=T,f=100');
    expect(prepared.result.placeholder.lines).toHaveLength(1);
  });

  // 【補足】壊れた base64、PNG でないデータ、MIME 型の不一致は描画せず代替テキストだけを返すことを確認。
  it('validates inline PNG payloads before rendering', () => {
    for (const testCase of [
      { data: 'AB==', mimeType: 'image/png', fallback: '[image: png]' },
      {
        data: Buffer.from('not a png').toString('base64'),
        mimeType: 'image/png',
        fallback: '[image: png]',
      },
      {
        data: PNG_1X1.toString('base64'),
        mimeType: 'image/jpeg',
        fallback: '[image: jpeg]',
      },
    ]) {
      expect(
        prepareInlineTerminalImage({
          data: testCase.data,
          mimeType: testCase.mimeType,
          contentWidth: 24,
          env: { TERM: 'xterm-kitty' },
          stdoutIsTTY: true,
        }),
      ).toEqual({ fallbackText: testCase.fallback, result: null });
    }
  });

  // 【補足】不正なペイロードの「失敗結果」もキャッシュ（ネガティブキャッシュ）し、同じデータを毎回デコードしない。
  // 上限 INLINE_DECODE_NEGATIVE_CACHE_LIMIT 件の LRU（最も古く使われたものから追い出す）であることを、
  // Buffer.from の呼び出し回数で確かめる。手順:
  //   1. 上限件数ぶん処理 → デコード回数 = 上限
  //   2. サイズ超過データ → デコード前に弾かれるので回数は増えない
  //   3. 先頭データを再処理 → キャッシュヒット（かつ最近使用扱いに更新）
  //   4. 新しいデータを追加 → 1 件追い出される（先頭は最近使ったので残り、2 番目が追い出される）
  //   5. 先頭はヒット、2 番目はミスして再デコード
  // createHash が呼ばれないこと＝キーにハッシュを使わず、重い計算をしていないことも確認。
  it('caches invalid inline payloads with bounded LRU eviction', () => {
    const sharedPrefix = 'A'.repeat(64);
    const invalidPayloads = Array.from(
      { length: INLINE_DECODE_NEGATIVE_CACHE_LIMIT + 1 },
      (_, index) => Buffer.from(`${sharedPrefix}${index}`).toString('base64'),
    );
    const bufferFrom = vi.spyOn(Buffer, 'from');
    const createHash = vi.spyOn(crypto, 'createHash');
    const prepare = (data: string) =>
      prepareInlineTerminalImage({
        data,
        mimeType: 'image/png',
        contentWidth: 24,
        env: { TERM: 'xterm-kitty' },
        stdoutIsTTY: true,
      });

    try {
      for (const data of invalidPayloads.slice(
        0,
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT,
      )) {
        prepare(data);
      }
      expect(bufferFrom).toHaveBeenCalledTimes(
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT,
      );

      prepare('A'.repeat(MAX_INLINE_IMAGE_ENCODED_LENGTH + 1));
      expect(bufferFrom).toHaveBeenCalledTimes(
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT,
      );

      prepare(invalidPayloads[0]);
      expect(bufferFrom).toHaveBeenCalledTimes(
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT,
      );

      prepare(invalidPayloads[INLINE_DECODE_NEGATIVE_CACHE_LIMIT]);
      expect(bufferFrom).toHaveBeenCalledTimes(
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT + 1,
      );

      prepare(invalidPayloads[0]);
      expect(bufferFrom).toHaveBeenCalledTimes(
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT + 1,
      );

      prepare(invalidPayloads[1]);
      expect(bufferFrom).toHaveBeenCalledTimes(
        INLINE_DECODE_NEGATIVE_CACHE_LIMIT + 2,
      );
      expect(createHash).not.toHaveBeenCalled();
    } finally {
      bufferFrom.mockRestore();
      createHash.mockRestore();
    }
  });

  // 【補足】件数だけでなく合計バイト数でもネガティブキャッシュを制限する。Buffer.byteLength を上限の半分を
  // 返すようモックし、2 件で満杯になる状況を作る。3 件目追加で最も古い未使用エントリ（[1]）が追い出され、
  // 再処理時に再デコードされることを確認。
  it('bounds invalid inline payload cache entries by total bytes', () => {
    const invalidPayloads = Array.from({ length: 3 }, (_, index) =>
      Buffer.from(`invalid byte budget payload ${index}`).toString('base64'),
    );
    const bufferFrom = vi.spyOn(Buffer, 'from');
    const byteLength = vi
      .spyOn(Buffer, 'byteLength')
      .mockReturnValue(INLINE_DECODE_NEGATIVE_CACHE_BYTE_LIMIT / 2);
    const prepare = (data: string) =>
      prepareInlineTerminalImage({
        data,
        mimeType: 'image/png',
        contentWidth: 24,
        env: { TERM: 'xterm-kitty' },
        stdoutIsTTY: true,
      });

    try {
      prepare(invalidPayloads[0]);
      prepare(invalidPayloads[1]);
      prepare(invalidPayloads[0]);
      prepare(invalidPayloads[2]);
      prepare(invalidPayloads[0]);
      expect(bufferFrom).toHaveBeenCalledTimes(3);

      prepare(invalidPayloads[1]);
      expect(bufferFrom).toHaveBeenCalledTimes(4);
      expect(byteLength).toHaveBeenCalledTimes(4);
    } finally {
      bufferFrom.mockRestore();
      byteLength.mockRestore();
    }
  });

  // 【補足】巨大な base64 はデコード前（Buffer.from 前）に拒否し、メモリを無駄に確保しないことを確認。
  it('rejects inline payloads above the shared image limit before decoding', () => {
    const oversizedBase64 = 'A'.repeat(MAX_INLINE_IMAGE_ENCODED_LENGTH + 1);
    const bufferFrom = vi.spyOn(Buffer, 'from');
    const createHash = vi.spyOn(crypto, 'createHash');

    try {
      expect(
        prepareInlineTerminalImage({
          data: oversizedBase64,
          mimeType: 'image/png',
          contentWidth: 24,
          env: { TERM: 'xterm-kitty' },
          stdoutIsTTY: true,
        }),
      ).toEqual({ fallbackText: '[image: png]', result: null });
      expect(bufferFrom).not.toHaveBeenCalled();
      expect(createHash).not.toHaveBeenCalled();
    } finally {
      bufferFrom.mockRestore();
      createHash.mockRestore();
    }
  });

  // 【補足】ヘッダー上の寸法が異常に大きい PNG（解凍爆弾などの防御）を拒否する。
  it('rejects inline PNG dimensions above the shared image limit', () => {
    expect(
      prepareInlineTerminalImage({
        data: pngWithSize(1_000_001, 1).toString('base64'),
        mimeType: 'image/png',
        contentWidth: 24,
        env: { TERM: 'xterm-kitty' },
        stdoutIsTTY: true,
      }),
    ).toEqual({ fallbackText: '[image: png]', result: null });
  });

  it('rejects inline PNGs above the total pixel limit', () => {
    const width = 8_001;
    const height = Math.floor(MAX_INLINE_IMAGE_PIXELS / width) + 1;
    expect(
      prepareInlineTerminalImage({
        data: pngWithSize(width, height).toString('base64'),
        mimeType: 'image/png',
        contentWidth: 24,
        env: { TERM: 'xterm-kitty' },
        stdoutIsTTY: true,
      }),
    ).toEqual({ fallbackText: '[image: png]', result: null });
  });

  // 【補足】disabled: true（画像表示オフ）なら描画結果は null、代替テキストだけ返す。
  it('does not render inline image data when output is disabled', () => {
    expect(
      prepareInlineTerminalImage({
        data: PNG_1X1.toString('base64'),
        mimeType: 'image/png',
        contentWidth: 24,
        env: { TERM: 'xterm-kitty' },
        stdoutIsTTY: true,
        disabled: true,
      }),
    ).toEqual({ fallbackText: '[image: 1x1 png]', result: null });
  });

  // 【補足】同じ入力なら同じ key を返し、React コンポーネントが再マウントされても画像を再転送せずに済むことを確認。
  it('exposes a stable render key on Kitty results so remounts can skip re-transmission', async () => {
    await fs.writeFile(imagePath, pngWithSize(1600, 800));
    const options = {
      display: {
        type: 'terminal_image' as const,
        filePath: imagePath,
        mimeType: 'image/png' as const,
      },
      contentWidth: 200,
      availableTerminalHeight: 100,
      env: { TERM: 'xterm-kitty' },
      stdoutIsTTY: true,
    };

    const first = renderTerminalImage(options);
    const second = renderTerminalImage(options);
    expect(first.kind).toBe('kitty');
    expect(second.kind).toBe('kitty');
    if (first.kind !== 'kitty' || second.kind !== 'kitty') return;
    expect(first.key).toBeTruthy();
    expect(second.key).toBe(first.key);

    // A different placement shape is a different image on the terminal grid and
    // therefore gets its own transmission key.
    // 配置サイズが異なれば端末グリッド上では別の画像になるので、別の転送キーを持つ。
    const resized = renderTerminalImage({ ...options, contentWidth: 30 });
    expect(resized.kind).toBe('kitty');
    if (resized.kind === 'kitty') {
      expect(resized.key).not.toBe(first.key);
    }
  });

  // 【補足】セッション中に転送済みの画像キーを記録する集合（wasKittyImageWritten / markKittyImageWritten）が
  // 上限 TRANSMITTED_KEY_LIMIT 件で古いものから追い出されることを確認。モジュールレベルの状態なので
  // Date.now() で他テストと衝突しない一意な接頭辞を使っている。
  it('tracks transmitted Kitty images for the session and bounds the set', () => {
    const unique = `transmit-${Date.now()}-`;
    expect(wasKittyImageWritten(`${unique}0`)).toBe(false);
    markKittyImageWritten(`${unique}0`);
    expect(wasKittyImageWritten(`${unique}0`)).toBe(true);

    // Exceeding the limit evicts the oldest key, so the set stays bounded.
    // 上限を超えると最も古いキーが追い出され、集合のサイズは上限内に保たれる。
    for (let i = 1; i <= TRANSMITTED_KEY_LIMIT; i++) {
      markKittyImageWritten(`${unique}${i}`);
    }
    expect(wasKittyImageWritten(`${unique}0`)).toBe(false);
    expect(wasKittyImageWritten(`${unique}${TRANSMITTED_KEY_LIMIT}`)).toBe(
      true,
    );
  });

  it.each(IMAGE_SIZE_CASES)(
    '%s',
    async (
      _name,
      imageWidth,
      imageHeight,
      contentWidth,
      availableTerminalHeight,
      expectedWidth,
      expectedRows,
    ) => {
      await fs.writeFile(imagePath, pngWithSize(imageWidth, imageHeight));

      const result = renderTerminalImage({
        display: {
          type: 'terminal_image',
          filePath: imagePath,
          mimeType: 'image/png',
        },
        contentWidth,
        availableTerminalHeight,
        env: { TERM: 'xterm-kitty' },
        stdoutIsTTY: true,
      });

      expect(result.kind).toBe('kitty');
      if (result.kind !== 'kitty') return;
      expect(result.sequence).toContain(`c=${expectedWidth},r=${expectedRows}`);
      expect(result.placeholder.lines).toHaveLength(expectedRows);
      expect(result.placeholder.lines[0].split('\u{10EEEE}').length - 1).toBe(
        expectedWidth,
      );
    },
  );

  // 【補足】tmux・SSH 経由・非 TTY では Kitty プロトコルを使わない（中継層でシーケンスが壊れる・届かない恐れ）。
  it('disables native placement in tmux, SSH, and non-TTY output', () => {
    expect(supportsKittyImageProtocol({ TERM: 'xterm-kitty' }, true)).toBe(
      true,
    );
    expect(
      supportsKittyImageProtocol(
        { TERM: 'xterm-kitty', TMUX: '/tmp/tmux' },
        true,
      ),
    ).toBe(false);
    expect(
      supportsKittyImageProtocol(
        { TERM: 'xterm-kitty', SSH_TTY: '/dev/pts/1' },
        true,
      ),
    ).toBe(false);
    expect(
      supportsKittyImageProtocol(
        { TERM: 'xterm-kitty', SSH_CLIENT: '10.0.0.1 51234 22' },
        true,
      ),
    ).toBe(false);
    expect(supportsKittyImageProtocol({ TERM: 'xterm-kitty' }, false)).toBe(
      false,
    );
  });

  it('detects Kitty and Ghostty native placement', () => {
    expect(
      supportsKittyImageProtocol(
        { KITTY_WINDOW_ID: '1', TERM: 'xterm-256color' },
        true,
      ),
    ).toBe(true);
    expect(supportsKittyImageProtocol({ TERM_PROGRAM: 'ghostty' }, true)).toBe(
      true,
    );
    expect(
      supportsKittyImageProtocol(
        { TERM_PROGRAM: 'ghostty', TMUX: '/tmp/tmux' },
        true,
      ),
    ).toBe(false);
  });

  // 【補足】Warp は Kitty の Unicode プレースホルダーに対応しないため、TERM が kitty でも使わない。
  // chafa も無ければ getTerminalImageRenderSupport は available: false と理由を返す。
  it('does not use Kitty Unicode placeholders in Warp', () => {
    expect(
      supportsKittyImageProtocol(
        { TERM: 'xterm-256color', TERM_PROGRAM: 'WarpTerminal' },
        true,
      ),
    ).toBe(false);
    expect(
      supportsKittyImageProtocol(
        { TERM: 'xterm-kitty', TERM_PROGRAM: 'WarpTerminal' },
        true,
      ),
    ).toBe(false);
    expect(
      getTerminalImageRenderSupport(
        {
          PATH: tempDir,
          TERM: 'xterm-256color',
          TERM_PROGRAM: 'WarpTerminal',
        },
        true,
      ),
    ).toEqual({
      available: false,
      reason:
        'No compatible native image protocol was detected, and chafa is not installed.',
    });
  });

  // 【補足】it.runIf(cond) は条件が真のときだけ実行するテスト（Windows では shebang スクリプトが動かないため除外）。
  // 偽 chafa は受け取った --colors と --size を出力する。期待値から、Kitty 非対応端末では chafa に切り替わり、
  // 幅 20 セル・縦横比から 5 行のサイズ指定で呼ばれることを確認する。
  // また TEST_RENDERER_SECRET が子プロセスに渡っていない（環境変数を絞って起動している）ことも検証する。
  it.runIf(process.platform !== 'win32')(
    'falls back to chafa symbol output',
    async () => {
      const binDir = path.join(tempDir, 'bin');
      await fs.mkdir(binDir);
      const chafaPath = path.join(binDir, 'chafa');
      await fs.writeFile(
        chafaPath,
        '#!/usr/bin/env node\nprocess.stdout.write(process.env.TEST_RENDERER_SECRET ? "LEAKED\\n" : `${process.argv.find((arg) => arg.startsWith("--colors="))} ${process.argv.find((arg) => arg.startsWith("--size="))}\\n`);\n',
      );
      await fs.chmod(chafaPath, 0o755);
      await fs.writeFile(imagePath, pngWithSize(1600, 800));

      const result = renderTerminalImage({
        display: {
          type: 'terminal_image',
          filePath: imagePath,
          mimeType: 'image/png',
        },
        contentWidth: 20,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          TERM: 'xterm-256color',
          TERM_PROGRAM: 'WarpTerminal',
          TEST_RENDERER_SECRET: 'must-not-reach-chafa',
        },
        stdoutIsTTY: true,
      });

      expect(result).toEqual({
        kind: 'ansi',
        lines: ['--colors=256 --size=20x5'],
      });
      expect(
        getTerminalImageRenderSupport(
          {
            PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
            TERM: 'xterm-256color',
            TERM_PROGRAM: 'WarpTerminal',
          },
          true,
        ),
      ).toEqual({ available: true });
    },
  );

  // 【補足】インライン画像は一時ファイルを作らず標準入力（引数 '-'）で chafa に渡すことを確認。
  // 偽 chafa は最後の引数と受信データ先頭 8 バイト（PNG シグネチャ 89504e47...）を出力する。
  it.runIf(process.platform !== 'win32')(
    'passes inline PNG bytes to chafa over stdin',
    async () => {
      const binDir = path.join(tempDir, 'inline-bin');
      await fs.mkdir(binDir);
      const chafaPath = path.join(binDir, 'chafa');
      await fs.writeFile(
        chafaPath,
        '#!/usr/bin/env node\nconst chunks=[];process.stdin.on("data",(chunk)=>chunks.push(chunk));process.stdin.on("end",()=>{const data=Buffer.concat(chunks);process.stdout.write(`${process.argv.at(-1)}:${data.subarray(0,8).toString("hex")}:${process.env.TEST_RENDERER_SECRET ? "LEAKED" : "safe"}\\n`);});\n',
      );
      await fs.chmod(chafaPath, 0o755);

      const prepared = prepareInlineTerminalImage({
        data: PNG_1X1.toString('base64'),
        mimeType: 'image/png',
        contentWidth: 20,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          TERM_PROGRAM: 'WarpTerminal',
          TEST_RENDERER_SECRET: 'must-not-reach-chafa',
        },
        stdoutIsTTY: true,
      });

      expect(prepared.result).toEqual({
        kind: 'ansi',
        lines: ['-:89504e470d0a1a0a:safe'],
      });
      expect(prepared.fallbackText).toBe('[image: 1x1 png]');
    },
  );

  // 【補足】Windows で chafa が .CMD シム（npm 等が作るバッチファイル）の場合、シェル経由で起動されるため、
  // パスに '&' などの cmd.exe メタ文字があるとコマンドインジェクションになり得る。その場合は起動前に拒否する。
  // process.platform は読み取り専用なので Object.defineProperty で一時的に 'win32' に書き換え、finally で戻す。
  it('rejects cmd.exe metacharacters before invoking a shell shim', async () => {
    const dangerousImagePath = path.join(tempDir, 'chart & whoami.png');
    await fs.writeFile(dangerousImagePath, PNG_1X1);
    const chafaPath = path.join(tempDir, 'chafa.CMD');
    await fs.writeFile(chafaPath, '@echo off\r\n');
    await fs.chmod(chafaPath, 0o755);

    const platformDescriptor = Object.getOwnPropertyDescriptor(
      process,
      'platform',
    );
    Object.defineProperty(process, 'platform', {
      ...platformDescriptor,
      value: 'win32',
    });
    try {
      const result = renderTerminalImage({
        display: {
          type: 'terminal_image',
          filePath: dangerousImagePath,
          mimeType: 'image/png',
        },
        contentWidth: 20,
        env: {
          PATH: tempDir,
          PATHEXT: '.CMD',
          TERM_PROGRAM: 'WarpTerminal',
        },
        stdoutIsTTY: true,
      });

      expect(result).toEqual({
        kind: 'unavailable',
        reason:
          'Image path contains characters that cannot be safely passed to the renderer on this platform.',
      });
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor);
      }
    }
  });

  it.runIf(process.platform !== 'win32')(
    'does not trust a project-local node_modules/.bin/chafa',
    // 【補足】プロジェクト内の node_modules/.bin にある chafa は（リポジトリ由来の悪意ある実行ファイルの恐れがあるため）
    // PATH 上にあっても信頼せず、「未インストール」扱いにすることを確認するセキュリティテスト。
    async () => {
      const localBin = path.join(tempDir, 'node_modules', '.bin');
      await fs.mkdir(localBin, { recursive: true });
      const chafaPath = path.join(localBin, 'chafa');
      await fs.writeFile(
        chafaPath,
        '#!/usr/bin/env node\nprocess.stdout.write("HACKED\\n");\n',
      );
      await fs.chmod(chafaPath, 0o755);

      expect(
        getTerminalImageRenderSupport(
          {
            PATH: localBin,
            TERM: 'xterm-256color',
            TERM_PROGRAM: 'WarpTerminal',
          },
          true,
        ),
      ).toEqual({
        available: false,
        reason:
          'No compatible native image protocol was detected, and chafa is not installed.',
      });

      const result = renderTerminalImage({
        display: {
          type: 'terminal_image',
          filePath: imagePath,
          mimeType: 'image/png',
        },
        contentWidth: 20,
        env: {
          PATH: localBin,
          TERM: 'xterm-256color',
          TERM_PROGRAM: 'WarpTerminal',
        },
        stdoutIsTTY: true,
      });
      expect(result).toEqual({
        kind: 'unavailable',
        reason:
          'No compatible native image protocol was detected, and chafa is not installed.',
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'surfaces chafa stderr when rendering fails',
    // 【補足】chafa が失敗したら、その標準エラー出力を理由としてユーザーに見せることを確認。
    async () => {
      const binDir = path.join(tempDir, 'bin');
      await fs.mkdir(binDir);
      const chafaPath = path.join(binDir, 'chafa');
      await fs.writeFile(
        chafaPath,
        '#!/usr/bin/env node\nprocess.stderr.write("libpng: invalid IHDR data\\n");\nprocess.exit(1);\n',
      );
      await fs.chmod(chafaPath, 0o755);

      const result = renderTerminalImage({
        display: {
          type: 'terminal_image',
          filePath: imagePath,
          mimeType: 'image/png',
        },
        contentWidth: 20,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          TERM: 'xterm-256color',
          TERM_PROGRAM: 'WarpTerminal',
        },
        stdoutIsTTY: true,
      });

      expect(result.kind).toBe('unavailable');
      expect(result.kind === 'unavailable' && result.reason).toContain(
        'libpng: invalid IHDR data',
      );
    },
  );

  it.runIf(process.platform !== 'win32')(
    'bounds a verbose chafa failure to a capped first line',
    // 【補足】長いエラー出力は 1 行目だけ・最大 200 文字＋'…' に切り詰め、UI が崩れないことを確認。
    async () => {
      const binDir = path.join(tempDir, 'bin');
      await fs.mkdir(binDir);
      const chafaPath = path.join(binDir, 'chafa');
      await fs.writeFile(
        chafaPath,
        '#!/usr/bin/env node\nprocess.stderr.write("E".repeat(300) + "\\nsecond line\\n");\nprocess.exit(1);\n',
      );
      await fs.chmod(chafaPath, 0o755);

      const result = renderTerminalImage({
        display: {
          type: 'terminal_image',
          filePath: imagePath,
          mimeType: 'image/png',
        },
        contentWidth: 20,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          TERM: 'xterm-256color',
          TERM_PROGRAM: 'WarpTerminal',
        },
        stdoutIsTTY: true,
      });

      expect(result.kind).toBe('unavailable');
      if (result.kind !== 'unavailable') return;
      expect(result.reason).toBe(`${'E'.repeat(200)}…`);
      expect(result.reason).not.toContain('\n');
      expect(result.reason).not.toContain('second line');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'caches a render so resize and restore do not re-spawn chafa',
    // 【補足】同期描画のため描画結果をキャッシュし、同じ条件では chafa を再起動しないことを確認。
    // 偽 chafa は起動されるたびに count.txt に 'x' を追記し、起動回数を数えられるようにしている。
    // キャッシュキーには画像の形（サイズ）とファイルの更新時刻（mtime）が含まれることも確かめる。
    async () => {
      const binDir = path.join(tempDir, 'bin');
      await fs.mkdir(binDir);
      // Pin the fake chafa to CommonJS: with no package type, Node's module
      // detection runs this extensionless require(...) script as ESM and the
      // require call fails.
      // 偽 chafa を CommonJS に固定する: package の type 指定が無いと、Node のモジュール判定が
      // 拡張子なしの require(...) スクリプトを ESM として実行してしまい、require 呼び出しが失敗する。
      await fs.writeFile(
        path.join(binDir, 'package.json'),
        '{"type":"commonjs"}\n',
      );
      const chafaPath = path.join(binDir, 'chafa');
      await fs.writeFile(
        chafaPath,
        '#!/usr/bin/env node\nconst fs = require("fs");\nconst path = require("path");\nfs.appendFileSync(path.join(__dirname, "count.txt"), "x\\n");\nprocess.stdout.write(`${process.argv.find((arg) => arg.startsWith("--size="))}\\n`);\n',
      );
      await fs.chmod(chafaPath, 0o755);
      await fs.writeFile(imagePath, pngWithSize(1600, 800));

      const options = {
        display: {
          type: 'terminal_image' as const,
          filePath: imagePath,
          mimeType: 'image/png' as const,
        },
        contentWidth: 20,
        env: {
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
          TERM: 'xterm-256color',
          TERM_PROGRAM: 'WarpTerminal',
        },
        stdoutIsTTY: true,
      };
      const spawnCount = async () => {
        try {
          const raw = await fs.readFile(path.join(binDir, 'count.txt'), 'utf8');
          return raw.split('x').length - 1;
        } catch {
          return 0;
        }
      };

      const first = renderTerminalImage(options);
      expect(first.kind).toBe('ansi');
      const second = renderTerminalImage(options);
      expect(second).toEqual(first);
      expect(await spawnCount()).toBe(1);

      // A different shape misses the cache and re-spawns the renderer.
      // 形が違えばキャッシュミスとなり、レンダラーを再起動する。
      await fs.writeFile(imagePath, pngWithSize(800, 1600));
      const third = renderTerminalImage(options);
      expect(third.kind).toBe('ansi');
      expect(await spawnCount()).toBe(2);

      // The same shape with a newer mtime invalidates the cached entry.
      // 形が同じでも更新時刻（mtime）が新しければキャッシュエントリは無効になる。
      const future = new Date(Date.now() + 10_000);
      await fs.utimes(imagePath, future, future);
      const fourth = renderTerminalImage(options);
      expect(fourth.kind).toBe('ansi');
      expect(await spawnCount()).toBe(3);
    },
  );

  // 【補足】Kitty 非対応かつ chafa も無い場合は、人が読める理由付きで 'unavailable' を返す。
  it('returns a readable fallback when chafa is unavailable', () => {
    const result = renderTerminalImage({
      display: {
        type: 'terminal_image',
        filePath: imagePath,
        mimeType: 'image/png',
      },
      contentWidth: 20,
      env: { PATH: tempDir },
      stdoutIsTTY: false,
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'chafa is not installed',
    );
    expect(getTerminalImageRenderSupport({ PATH: tempDir }, true)).toEqual({
      available: false,
      reason:
        'No compatible native image protocol was detected, and chafa is not installed.',
    });
  });

  // 【補足】セッション復元時などに再描画する際、ファイルが消えている・PNG でない・サイズ上限（8MiB）超過の
  // いずれでも例外にせず 'unavailable' を返すことを確認。truncate で中身の無い大きなファイルを作っている。
  it('rejects missing and invalid PNG files during restored rendering', async () => {
    const missing = renderTerminalImage({
      display: {
        type: 'terminal_image',
        filePath: path.join(tempDir, 'missing.png'),
        mimeType: 'image/png',
      },
      contentWidth: 20,
      env: { TERM: 'xterm-kitty' },
      stdoutIsTTY: true,
    });
    expect(missing.kind).toBe('unavailable');

    await fs.writeFile(imagePath, 'not a png');
    const invalid = renderTerminalImage({
      display: {
        type: 'terminal_image',
        filePath: imagePath,
        mimeType: 'image/png',
      },
      contentWidth: 20,
      env: { TERM: 'xterm-kitty' },
      stdoutIsTTY: true,
    });
    expect(invalid).toEqual({
      kind: 'unavailable',
      reason: 'Image is not a valid PNG.',
    });

    const oversizedPath = path.join(tempDir, 'oversized.png');
    const handle = await fs.open(oversizedPath, 'w');
    await handle.truncate(8 * 1024 * 1024 + 1);
    await handle.close();
    const oversized = renderTerminalImage({
      display: {
        type: 'terminal_image',
        filePath: oversizedPath,
        mimeType: 'image/png',
      },
      contentWidth: 20,
      env: { TERM: 'xterm-kitty' },
      stdoutIsTTY: true,
    });
    expect(oversized.kind).toBe('unavailable');
    expect(oversized.kind === 'unavailable' && oversized.reason).toContain(
      'display limit',
    );
  });
});

// 【補足】モデルが指定した画像パスに cmd.exe の特殊文字（& | < > ^ % " ! ( ) 改行）が含まれるかの判定。
// 通常のパス（空白や Windows のバックスラッシュを含む）は誤検知しないことも確認する。
describe('containsCmdShellMetacharacters', () => {
  it('flags cmd.exe metacharacters in a model-supplied path', () => {
    for (const dangerous of [
      'chart & whoami.png',
      'a|b.png',
      'a<b.png',
      'a>b.png',
      'a^b.png',
      'a%PATH%.png',
      'a"b.png',
      'a!b.png',
      'a(b).png',
      'a\nb.png',
      'a\rb.png',
    ]) {
      expect(containsCmdShellMetacharacters(dangerous)).toBe(true);
    }
  });

  it('accepts ordinary image paths', () => {
    for (const safe of [
      '/workspace/chart.png',
      '/workspace/reports/q3-summary.png',
      '/workspace/img_2026-08-01.png',
      '/workspace/my image.png',
      'C:\\Users\\me\\Pictures\\vacation.png',
    ]) {
      expect(containsCmdShellMetacharacters(safe)).toBe(false);
    }
  });
});
