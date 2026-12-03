import { test, expect } from '@playwright/test';
// 【補足】このファイルの役割: src/png.ts の簡易 PNG パーサー（ヘッダーから幅・高さを読む）の単体テスト。
// 1x1 の正しい PNG（base64）でサイズが読めること、PNG でないバイト列では例外になることを確認する。
// スクリーンショットのサイズ検証（android.ts / ios.ts のテスト）はこのパーサーに依存している。
import { PNG } from '../src/png';

test.describe('png', () => {
  test('should be able to parse png', () => {
    const buffer =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYAAAAAMAAWgmWQ0AAAAASUVORK5CYII=';
    const png = new PNG(Buffer.from(buffer, 'base64'));
    expect(png.getDimensions().width).toBe(1);
    expect(png.getDimensions().height).toBe(1);
  });

  test('should be able to detect an invalid png', () => {
    const buffer = btoa('IAMADUCKIAMADUCKIAMADUCKIAMADUCKIAMADUCK');
    const png = new PNG(Buffer.from(buffer, 'base64'));
    expect(() => png.getDimensions()).toThrow();
  });
});
