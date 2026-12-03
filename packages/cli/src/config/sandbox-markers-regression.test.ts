/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRuntimeEnvironment,
  loadEnvironment,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
} from './environment.js';
import type { Settings } from './settingsSchema.js';

// 【補足】このファイルの役割: environment.ts の .env 読み込み処理に対するセキュリティ回帰テスト。
// SANDBOX / SANDBOX_ENFORCEMENT は「サンドボックス内で実行中か、どの強度か」をランチャー（起動側プロセス）が
// 子プロセスに伝えるための目印（marker）の環境変数で、core 側（runtime-shell-policy.ts、prompts.ts など）が参照する。
// もしプロジェクトやホームの .env、settings.env からこれを書けてしまうと、実際はサンドボックス外なのに
// 「サンドボックス内」と偽装でき、安全側の制御をすり抜けられる。そこで:
//   1. ファイル由来のマーカーは、初回読み込み（loadEnvironment）・再読み込み（reloadEnvironment）・
//      スナップショット構築（buildRuntimeEnvironment）のすべての経路で拒否される
//   2. ランチャーが本当に設定したマーカーは .env に別の値があっても上書きされずに保たれる
// の 2 点を、5 種類の設定ソースそれぞれで検証する。大文字小文字違いのキー（sandbox, Sandbox）も対象。

// 【補足】fixture は一時ディレクトリのルート、workspace はプロジェクト、home は偽のホームディレクトリ。
// vi.stubEnv で HOME / QWEN_HOME をここへ向け、実ユーザーの ~/.env などを読まないよう隔離する。
let fixture: string;
let workspace: string;
let home: string;
const markerKeys = [
  'SANDBOX',
  'sandbox',
  'Sandbox',
  'SANDBOX_ENFORCEMENT',
  'sandbox_enforcement',
  'Sandbox_Enforcement',
] as const;

beforeEach(() => {
  fixture = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-markers-')),
  );
  workspace = path.join(fixture, 'workspace');
  home = path.join(fixture, 'home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('QWEN_HOME', path.join(home, '.qwen'));
  vi.stubEnv('CLOUD_SHELL', undefined);
  vi.stubEnv('BOUNDARY_REGRESSION_VALUE', undefined);
  for (const key of markerKeys) vi.stubEnv(key, undefined);
  resetEnvironmentTrackingForTesting();
});

afterEach(() => {
  resetEnvironmentTrackingForTesting();
  vi.unstubAllEnvs();
  fs.rmSync(fixture, { recursive: true, force: true });
});

// 【補足】指定のソース（'project:.env' や 'home:.qwen/.env' など。':' の前が基準ディレクトリ、後ろが相対パス）に
// 全マーカーキーと通常のキー BOUNDARY_REGRESSION_VALUE を書き込む。'settings.env' の場合はファイルではなく
// 設定オブジェクトの env に入れる。通常キーは「拒否しすぎていない（普通の値は読める）」ことの確認用。
function installFixture(source: string): Settings {
  const values = {
    ...Object.fromEntries(markerKeys.map((key) => [key, 'fixture-marker'])),
    BOUNDARY_REGRESSION_VALUE: 'ordinary-value',
  };
  const settings = { advanced: { excludedEnvVars: [] } } as Settings;
  if (source === 'settings.env') {
    settings.env = values;
  } else {
    const base = source.startsWith('home:') ? home : workspace;
    const file = path.join(base, source.split(':')[1]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      Object.entries(values)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
    );
  }
  return settings;
}

describe('sandbox runtime markers', () => {
  for (const source of [
    'project:.env',
    'project:.qwen/.env',
    'home:.env',
    'home:.qwen/.env',
    'settings.env',
  ]) {
    // 【補足】expect.soft は失敗してもテストを即中断せず、全項目を確認してからまとめて失敗を報告する。
    // どの経路・どのキーで漏れたかを一度に把握できるようにするため。
    it(`rejects file-sourced markers from ${source} on every application path`, () => {
      const settings = installFixture(source);
      loadEnvironment(settings, workspace);
      for (const key of markerKeys)
        expect.soft(process.env[key], `initial load ${key}`).toBeUndefined();
      expect
        .soft(process.env['BOUNDARY_REGRESSION_VALUE'])
        .toBe('ordinary-value');
      reloadEnvironment(settings, workspace, true);
      for (const key of markerKeys)
        expect.soft(process.env[key], `reload ${key}`).toBeUndefined();
      const snapshot = buildRuntimeEnvironment(settings, workspace, {}, true);
      for (const key of markerKeys)
        expect
          .soft(snapshot.effectiveEnv[key], `snapshot ${key}`)
          .toBeUndefined();
      expect
        .soft(snapshot.effectiveEnv['BOUNDARY_REGRESSION_VALUE'])
        .toBe('ordinary-value');
    });

    it(`preserves launcher markers when ${source} contains other values`, () => {
      const settings = installFixture(source);
      vi.stubEnv('SANDBOX', 'bwrap');
      vi.stubEnv('SANDBOX_ENFORCEMENT', 'full');
      loadEnvironment(settings, workspace);
      reloadEnvironment(settings, workspace, true);
      expect(process.env['SANDBOX']).toBe('bwrap');
      expect(process.env['SANDBOX_ENFORCEMENT']).toBe('full');
      const snapshot = buildRuntimeEnvironment(
        settings,
        workspace,
        {
          SANDBOX: 'bwrap',
          SANDBOX_ENFORCEMENT: 'full',
        },
        true,
      );
      expect(snapshot.effectiveEnv['SANDBOX']).toBe('bwrap');
      expect(snapshot.effectiveEnv['SANDBOX_ENFORCEMENT']).toBe('full');
    });
  }
});
