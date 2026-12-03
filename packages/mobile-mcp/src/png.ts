// 【補足】このファイルの役割: PNG 画像のバイト列から幅・高さだけを読み取る最小限のパーサー。
// 画像全体をデコードせず、ヘッダーの固定位置を読むだけなので高速。
// server.ts の mobile_take_screenshot（new PNG(screenshot).getDimensions()）から呼ばれ、
// 受け取ったデータが PNG かの検証と、縮小後の幅（幅 / 画面スケール）の計算に使われる。
export interface PngDimensions {
  width: number;
  height: number;
}

export class PNG {
  // 【補足】コンストラクタ引数に private readonly を付けると、同名のフィールド宣言と代入を自動で行う
  // TypeScript の「パラメータプロパティ」構文（Java ならフィールド宣言 + this.buffer = buffer が必要）。
  public constructor(private readonly buffer: Buffer) {}

  // 【補足】PNG の構造: 先頭 8 バイトがシグネチャ（\x89PNG\r\n\x1a\n）、続く最初のチャンクは必ず IHDR で、
  // [長さ 4][種別 "IHDR" 4][幅 4][高さ 4]... なので、幅はオフセット 16、高さは 20 から
  // big-endian の 32bit 符号なし整数として読める。シグネチャが違えば PNG ではないとして例外を投げる。
  public getDimensions(): PngDimensions {
    const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (!this.buffer.subarray(0, 8).equals(pngSignature)) {
      throw new Error('Not a valid PNG file');
    }

    const width = this.buffer.readUInt32BE(16);
    const height = this.buffer.readUInt32BE(20);
    return { width, height };
  }
}
