import { execFileSync, spawnSync } from 'child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { trace } from './logger';

// 【補足】このファイルの役割: スクリーンショット画像の縮小・JPEG 変換を外部コマンドで行うユーティリティ。
// Node 用の画像ライブラリ（sharp 等）に依存せず、macOS 標準の sips、無ければ ImageMagick（magick）を
// 子プロセスとして同期実行する。どちらも無ければ縮小せず PNG のまま返す（isScalingAvailable で判定）。
// 呼び出し元: ./server.ts の mobile_take_screenshot ツール
//   Image.fromBuffer(png).resize(幅 / 画面スケール).jpeg({ quality: 75 }).toBuffer()
// 目的は、Retina 等の高解像度スクリーンショットを論理解像度まで縮めて JPEG 化し、
// LLM に送る画像のサイズ（トークン消費・転送量）を減らすこと。

const DEFAULT_JPEG_QUALITY = 75;

// 【補足】ビルダー（メソッドチェーン）形式の画像変換器。resize / jpeg / png で設定を積み、
// toBuffer() で実際に変換する。各メソッドが this を返すので Java の Builder パターンと同じ書き方ができる。
export class ImageTransformer {
  private newWidth: number = 0;
  private newFormat: 'jpg' | 'png' = 'png';
  private jpegOptions: { quality: number } = { quality: DEFAULT_JPEG_QUALITY };

  constructor(private buffer: Buffer) {}

  public resize(width: number): ImageTransformer {
    this.newWidth = width;
    return this;
  }

  public jpeg(options: { quality: number }): ImageTransformer {
    this.newFormat = 'jpg';
    this.jpegOptions = options;
    return this;
  }

  public png(): ImageTransformer {
    this.newFormat = 'png';
    return this;
  }

  // 【補足】変換の実行。macOS で sips が使えればまず sips を試し、失敗したら ImageMagick にフォールバックする。
  // どちらも失敗したら例外。spawnSync による同期実行なので、変換中はイベントループがブロックされる点に注意。
  public toBuffer(): Buffer {
    if (isSipsInstalled()) {
      try {
        return this.toBufferWithSips();
      } catch (error) {
        trace(`Sips failed, falling back to ImageMagick: ${error}`);
      }
    }

    try {
      return this.toBufferWithImageMagick();
    } catch (error) {
      trace(`ImageMagick failed: ${error}`);
      throw new Error(
        'Image scaling unavailable (requires Sips or ImageMagick).',
      );
    }
  }

  // 【補足】sips の JPEG 品質は数値ではなく段階（low/normal/high/best）で指定するため、0〜100 の値を丸める。
  private qualityToSips(q: number): 'low' | 'normal' | 'high' | 'best' {
    if (q >= 90) {
      return 'best';
    }

    if (q >= 75) {
      return 'high';
    }

    if (q >= 50) {
      return 'normal';
    }

    return 'low';
  }

  // 【補足】sips はファイル入出力しかできないため、一時ディレクトリ（mkdtempSync で衝突しない名前を作成）に
  // 入力を書き出して変換し、出力ファイルを読み戻す。finally で一時ディレクトリを必ず削除する。
  // 【補足】sips の -Z は「幅・高さの大きい方」を指定値に収める縮小なので、縦長画面では
  // ImageMagick 版（幅を指定値にする）と結果のサイズが異なりうる。
  private toBufferWithSips(): Buffer {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-'));
    const inputFile = path.join(tempDir, 'input');
    const outputFile = path.join(
      tempDir,
      `output.${this.newFormat === 'jpg' ? 'jpg' : 'png'}`,
    );

    try {
      fs.writeFileSync(inputFile, this.buffer);

      const args = ['-s', 'format', this.newFormat === 'jpg' ? 'jpeg' : 'png'];
      if (this.newFormat === 'jpg') {
        args.push(
          '-s',
          'formatOptions',
          this.qualityToSips(this.jpegOptions.quality),
        );
      }

      args.push('-Z', `${this.newWidth}`);
      args.push('--out', outputFile);
      args.push(inputFile);

      trace(`Running sips command: /usr/bin/sips ${args.join(' ')}`);
      const proc = spawnSync('/usr/bin/sips', args, {
        maxBuffer: 8 * 1024 * 1024,
      });

      if (proc.status !== 0) {
        throw new Error(`Sips failed with status ${proc.status}`);
      }

      const outputBuffer = fs.readFileSync(outputFile);
      trace('Sips returned buffer of size: ' + outputBuffer.length);
      return outputBuffer;
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (error) {
        // Ignore cleanup errors
        // 後片付けのエラーは無視する
      }
    }
  }

  // 【補足】ImageMagick は標準入力（'-'）から読み、`形式:-` で標準出力へ書かせるので一時ファイル不要。
  // `${幅}x` は「幅を指定し、高さは比率維持」の指定。
  // 【補足】終了コード（proc.status）を確認せず stdout を返すため、magick が無い/失敗した場合でも
  // 例外にならず空や不完全なバッファが返る可能性がある【推測】。
  private toBufferWithImageMagick(): Buffer {
    const magickArgs = [
      '-',
      '-resize',
      `${this.newWidth}x`,
      '-quality',
      `${this.jpegOptions.quality}`,
      `${this.newFormat}:-`,
    ];
    trace(`Running magick command: magick ${magickArgs.join(' ')}`);

    const proc = spawnSync('magick', magickArgs, {
      maxBuffer: 8 * 1024 * 1024,
      input: this.buffer,
    });

    return proc.stdout;
  }
}

// 【補足】ImageTransformer を生成するための入口クラス（Image.fromBuffer(buf).resize(...) の形で使う）。
export class Image {
  constructor(private buffer: Buffer) {}

  public static fromBuffer(buffer: Buffer): Image {
    return new Image(buffer);
  }

  public resize(width: number): ImageTransformer {
    return new ImageTransformer(this.buffer).resize(width);
  }

  public jpeg(options: { quality: number }): ImageTransformer {
    return new ImageTransformer(this.buffer).jpeg(options);
  }
}

const isDarwin = (): boolean => {
  return os.platform() === 'darwin';
};

// 【補足】sips は macOS（darwin）専用なので、他 OS では実行を試さず false。
// execFileSync はシェルを介さずにコマンドを直接実行する（引数のインジェクションが起きない）。
export const isSipsInstalled = (): boolean => {
  if (!isDarwin()) {
    return false;
  }

  try {
    execFileSync('/usr/bin/sips', ['--version']);
    return true;
  } catch (error) {
    return false;
  }
};

// 【補足】`magick --version` の出力に "Version: ImageMagick" を含むかで判定する（同名の別コマンドを除外）。
export const isImageMagickInstalled = (): boolean => {
  try {
    return (
      execFileSync('magick', ['--version'])
        .toString()
        .split('\n')
        .filter((line) => line.includes('Version: ImageMagick')).length > 0
    );
  } catch (error) {
    return false;
  }
};

// 【補足】どちらかの変換手段があるか。server.ts はこれが false なら PNG のまま返す。
// 呼ばれるたびに外部コマンドを起動して確認する（結果はキャッシュされない）。
export const isScalingAvailable = (): boolean => {
  return isImageMagickInstalled() || isSipsInstalled();
};
