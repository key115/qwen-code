/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { registerBrandRoutes } from './brand.js';
import { loadSettings } from '../../config/settings.js';
import type {
  LoadedSettings,
  Settings,
  SettingsFile,
} from '../../config/settings.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/brand.ts の registerBrandRoutes() が登録する
// GET /brand（Web Shell の製品名・ロゴを返すルート）のテスト。
// 設定の読み込み（loadSettings）をモックして各設定レイヤーの内容を自在に与え、実際の解決処理
// （packages/cli/src/services/web-shell-brand.ts の resolveWebShellBrand()）は本物を通す。
// 検証の柱: ①ワークスペース設定は読まない（リポジトリがブランドを書き換えられない）
// ②ロゴファイルは data URI に変換する ③設定不備は応答を失敗させず、運用者向けに stderr に 1 件 1 行で警告する。

// 【補足】settings モジュールは importOriginal() で本物を読み込み、loadSettings だけ vi.fn に差し替える。
// stderr 出力ヘルパーも同様に writeStderrLine だけ差し替え、警告行の内容を検証できるようにする。
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return { ...actual, loadSettings: vi.fn() };
});

vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/stdioHelpers.js')>();
  return { ...actual, writeStderrLine: vi.fn() };
});

// The resolver reads the pre-substitution snapshot, so the stub must carry
// every field a real SettingsFile has — omitting `originalSettings` hid
// that dependency behind the `as never` until the placeholder guard moved
// the read. The return type is annotated so a future field the resolver
// needs fails typecheck here instead of silently reverting to `{}` bodies.
//
// 日本語
// 解決処理（resolver）は置換前のスナップショット（originalSettings）を読むので、スタブは本物の SettingsFile が持つ
// すべてのフィールドを備えていなければならない — `originalSettings` を省いていたせいで、プレースホルダーの防御処理が
// 読み込み箇所を移すまで、その依存が `as never` の陰に隠れていた。戻り値の型を明示しておくことで、将来 resolver が
// 必要とするフィールドが増えたときに、本文が黙って `{}` に戻るのではなく、ここで型チェックエラーになる。
// 【補足】settings は環境変数（${VAR}）置換後の値、originalSettings は置換前の値。structuredClone は深いコピーを作る標準関数。
const file = (settings: Record<string, unknown>): SettingsFile => ({
  settings: settings as Settings,
  originalSettings: structuredClone(settings) as Settings,
  path: '/stub/settings.json',
});

// 【補足】system / systemDefaults / user の各レイヤーに設定を与えて loadSettings の戻り値を固定するヘルパー。
// workspace レイヤーは常に空（ルートはワークスペース設定を読まないため）。
function stubSettings(scopes: {
  system?: Record<string, unknown>;
  systemDefaults?: Record<string, unknown>;
  user?: Record<string, unknown>;
}): void {
  vi.mocked(loadSettings).mockReturnValue({
    system: file(scopes.system ?? {}),
    systemDefaults: file(scopes.systemDefaults ?? {}),
    user: file(scopes.user ?? {}),
    workspace: file({}),
  } as unknown as LoadedSettings);
}

// 【補足】GET /brand だけを登録した express アプリを作る。boundWorkspace は設定ファイル探索用の主ワークスペースのパス。
function makeApp() {
  const app = express();
  registerBrandRoutes(app, { boundWorkspace: '/workspace' });
  return app;
}

// 【補足】各テストでロゴファイル置き場の一時ディレクトリを作り、後で削除する。clearAllMocks でモックの呼び出し記録を消す。
describe('GET /brand', () => {
  let dir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-route-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】何も設定されていなければ空オブジェクト {} を返す（クライアントは既定のブランドを使う）。
  it('answers an empty brand when nothing is configured', async () => {
    stubSettings({});
    const response = await request(makeApp()).get('/brand');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({});
  });

  // 【補足】ユーザー設定の ui.brand.name がそのまま name として返る。
  it('answers the configured name', async () => {
    stubSettings({ user: { ui: { brand: { name: 'QiuQiu Code' } } } });
    const response = await request(makeApp()).get('/brand');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ name: 'QiuQiu Code' });
  });

  // 【補足】ロゴファイル（SVG）を読み込んで data URI（data:image/svg+xml,<URL エンコードした中身>）に変換して返す。
  // ブラウザがデーモンのファイルシステムを直接読めないため、中身を埋め込んで渡す。
  it('resolves a logo file into a data URI', async () => {
    const logoPath = path.join(dir, 'logo.svg');
    fs.writeFileSync(
      logoPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>',
    );
    stubSettings({ user: { ui: { brand: { logoPath } } } });
    const response = await request(makeApp()).get('/brand');
    expect(response.status).toBe(200);
    expect(response.body.logoDataUri).toBe(
      `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>')}`,
    );
    // A well-formed logo produces no advisory: the operator's stderr stays
    // clean unless something actually needs their attention.
    // 正しい形式のロゴなら注意書きは出ない: 本当に対応が必要なときを除き、運用者の stderr はきれいなまま保たれる。
    expect(writeStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】loadSettings が skipWorkspaceSettings: true（ワークスペース設定を読まない）と skipLoadEnvironment: true
  // （.env を読み込まない）で呼ばれることを検証する。開いたリポジトリがブランドを偽装できないようにするための安全策。
  it('never loads workspace settings', async () => {
    stubSettings({});
    await request(makeApp()).get('/brand');
    expect(loadSettings).toHaveBeenCalledWith('/workspace', {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
    });
  });

  // 【補足】ロゴファイルが存在しなくても name は返し（部分的に成功させる）、ロゴが拒否されたことを stderr に報告する。
  it('keeps the name and reports the rejection when the logo cannot be read', async () => {
    stubSettings({
      user: {
        ui: {
          brand: {
            name: 'QiuQiu Code',
            logoPath: path.join(dir, 'missing.svg'),
          },
        },
      },
    });
    const response = await request(makeApp()).get('/brand');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ name: 'QiuQiu Code' });
    // The protocol reference publishes this exact line as the operator's only
    // channel for "my logo was refused", so both prefixes are pinned: the
    // route's `qwen serve: GET /brand: ` and the resolver's `ui.brand.logoPath `.
    // プロトコルのリファレンス文書は、この行そのものを「ロゴが拒否された」ことを運用者が知る唯一の手段として
    // 公開しているので、両方の接頭辞を固定する: ルート側の `qwen serve: GET /brand: ` と、
    // resolver 側の `ui.brand.logoPath `。
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringMatching(
        /^qwen serve: GET \/brand: ui\.brand\.logoPath does not exist: /,
      ),
    );
  });

  it('writes one stderr line per misconfigured brand key', () => {
    // A name placeholder AND a missing logo in the same layer must each get
    // their own line — a joined line would displace one reason and break a
    // log rule keyed on either prefix. The user layer is built as the loader
    // actually produces it: substituted `settings` over a pre-substitution
    // `originalSettings` snapshot.
    //
    // 日本語
    // 同じレイヤーに名前のプレースホルダーとロゴの欠落が両方ある場合、それぞれに専用の行が必要 — 1 行に連結すると
    // 片方の理由が押しのけられ、どちらかの接頭辞をキーにしたログ監視ルールが壊れる。ユーザーレイヤーは
    // ローダーが実際に作るとおりに組み立てる: 置換後の `settings` と、置換前の `originalSettings` スナップショット。
    // 【補足】originalSettings の name が '${PRODUCT_NAME}'（環境変数プレースホルダー）なので、置換後の値
    // 'Repo Supplied Name' は採用されない。置換元の環境変数はプロセス全体で共有され、ワークスペースから供給されうるため。
    vi.mocked(loadSettings).mockReturnValue({
      system: file({}),
      systemDefaults: file({}),
      user: {
        settings: {
          ui: {
            brand: {
              name: 'Repo Supplied Name',
              logoPath: path.join(dir, 'missing.svg'),
            },
          },
        },
        originalSettings: {
          ui: {
            brand: {
              name: '${PRODUCT_NAME}',
              logoPath: path.join(dir, 'missing.svg'),
            },
          },
        },
        path: '/stub/settings.json',
      },
      workspace: file({}),
    } as unknown as LoadedSettings);

    return request(makeApp())
      .get('/brand')
      .expect(200)
      .then(() => {
        expect(writeStderrLine).toHaveBeenCalledTimes(2);
        expect(writeStderrLine).toHaveBeenCalledWith(
          expect.stringMatching(/^qwen serve: GET \/brand: ui\.brand\.name /),
        );
        expect(writeStderrLine).toHaveBeenCalledWith(
          expect.stringMatching(
            /^qwen serve: GET \/brand: ui\.brand\.logoPath /,
          ),
        );
      });
  });

  // 【補足】設定の読み込み自体が例外を投げても 500 にせず、空のブランドで 200 を返し、原因を stderr に記録する（縮退動作）。
  it('degrades to an empty brand instead of failing when settings cannot load', async () => {
    vi.mocked(loadSettings).mockImplementation(() => {
      throw new Error('settings exploded');
    });
    const response = await request(makeApp()).get('/brand');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({});
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('settings exploded'),
    );
  });
});
