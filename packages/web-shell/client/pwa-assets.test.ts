// 【補足】このファイルの役割: リポジトリにコミットされている PWA（Progressive Web App）用の静的ファイル
// （client/public/manifest.webmanifest とアイコン画像）が正しいかを検証するテスト。
// manifest はブラウザが「アプリとしてインストール」する際に読む JSON で、name / scope / icons などを定義する。
// また、daemon 側（@qwen-code/sdk/daemon の WEB_SHELL_PWA_ASSETS）が配信するルート一覧と
// クライアント側の前提がずれていないことも確認する。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WEB_SHELL_PWA_ASSETS } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';

// 【補足】__dirname はこのテストファイルのあるディレクトリ。vitest 実行時に利用できる。
const PUBLIC_DIR = resolve(__dirname, 'public');

describe('committed PWA assets', () => {
  // manifest の名前・開始 URL・スコープ・表示モードが期待どおりで、
  // 列挙されたアイコンファイルが実際に public/ 配下に存在することを検証する。
  // 【補足】JSON.parse の戻り値は any 型なので、`as { ... }` で期待する形の型を付けている
  // （Java のキャストに近いが、実行時チェックはしない）。
  it('keeps the install manifest identity, scope, and icons valid', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'),
    ) as {
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{
        src: string;
        sizes: string;
        type: string;
        purpose: string;
      }>;
    };

    expect(manifest).toMatchObject({
      name: 'Qwen Code',
      short_name: 'Qwen Code',
      start_url: '/',
      scope: '/',
      display: 'standalone',
    });
    // scope と start_url を一致させておかないと、インストール後に開始ページがアプリの範囲外扱いになる。
    expect(manifest.scope).toBe(manifest.start_url);
    expect(manifest.icons).toEqual([
      {
        src: '/assets/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/assets/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/assets/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
    ]);
    // src は '/assets/...' のような絶対パスなので、先頭の '/' を落として public/ からの相対パスにして存在確認する。
    for (const { src } of manifest.icons) {
      expect(existsSync(resolve(PUBLIC_DIR, src.slice(1)))).toBe(true);
    }
  });

  // daemon が公開する PWA 用ルート（manifest と Service Worker スクリプト）の一覧が
  // 期待どおりであることを確認する。ルートを変えると、クライアント側の登録先と食い違うため。
  it('uses the same public route table as the daemon', () => {
    expect(WEB_SHELL_PWA_ASSETS.map(({ route }) => route)).toEqual([
      '/manifest.webmanifest',
      '/sw.js',
    ]);
  });
});
