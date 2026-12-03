/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { getSystemInfoFields } from './systemInfoFields.js';
import type { ExtendedSystemInfo } from './systemInfo.js';
import { setLanguageAsync, t } from '../i18n/index.js';

// 【補足】このファイルの役割: systemInfoFields.ts の getSystemInfoFields() の単体テスト。
// systemInfo.ts が集めた ExtendedSystemInfo を、/about 画面などで表示する
// 「ラベル（i18n 翻訳済み）と値」の配列に変換する処理を検証する。
// 主な検証点: 認証方式の表示名変換、表示順序、プロキシ URL の資格情報マスク、
// 任意項目（Agent Loop）の有無による出し分け。

describe('getAboutSystemInfoFields', () => {
  // 【補足】言語設定はモジュール全体で共有される状態なので、各テスト後に英語へ戻して
  // 他のテストのラベル比較（英語前提）に影響しないようにする。
  afterEach(async () => {
    await setLanguageAsync('en');
  });

  // 【補足】内部の認証種別 ID 'qwen-subscription' が、英語・中国語どちらの UI でも
  // 製品名 'Qwen Subscription'（翻訳しない固有名）として表示されることを確認する。
  // `as const` は配列要素をリテラル型 'en' | 'zh' として扱わせる TypeScript の指定。
  it.each(['en', 'zh'] as const)(
    'displays Qwen Subscription as the auth name in %s',
    async (language) => {
      await setLanguageAsync(language);
      const info: ExtendedSystemInfo = {
        cliVersion: '1.0.0',
        osPlatform: 'darwin',
        osArch: 'arm64',
        osRelease: '23.0.0',
        nodeVersion: 'v22.0.0',
        npmVersion: '10.0.0',
        sandboxEnv: 'no sandbox',
        modelVersion: 'qwen3.8-max',
        selectedAuthType: 'qwen-subscription',
        ideClient: '',
        sessionId: 'test-session-id',
        memoryUsage: '100 MB',
      };

      expect(
        getSystemInfoFields(info).find((f) => f.label === t('Auth')),
      ).toEqual({ label: t('Auth'), value: 'Qwen Subscription' });
    },
  );

  // 【補足】表示項目の並び順を固定し、Sandbox と Proxy が Session ID の後に来ることを検証する。
  // あわせて、プロキシ URL 内のユーザー名・パスワードが '***' にマスクされることも確認している
  // （画面共有やバグ報告で資格情報が漏れないようにするため）。
  it('orders sandbox/proxy after session id', () => {
    const info: ExtendedSystemInfo = {
      cliVersion: '1.0.0',
      osPlatform: 'darwin',
      osArch: 'arm64',
      osRelease: '23.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: 'test-ide',
      lspStatus: 'enabled, 1/1 ready',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
      gitCommit: undefined,
      proxy: 'http://user:pass@localhost:7890',
    };

    const fields = getSystemInfoFields(info);
    const labels = fields.map((f) => f.label);

    expect(labels).toEqual([
      'Qwen Code',
      'Runtime',
      'IDE Client',
      'LSP',
      'OS',
      'Auth',
      'Model',
      'Fast Model',
      'Session ID',
      'Sandbox',
      'Proxy',
      'Memory Usage',
    ]);

    expect(labels.indexOf('Session ID')).toBeLessThan(
      labels.indexOf('Sandbox'),
    );
    expect(labels.indexOf('Session ID')).toBeLessThan(labels.indexOf('Proxy'));

    const lspField = fields.find((f) => f.label === 'LSP');
    expect(lspField?.value).toBe('enabled, 1/1 ready');

    const proxyField = fields.find((f) => f.label === 'Proxy');
    expect(proxyField?.value).toBe('http://***:***@localhost:7890/');
  });

  // 【補足】プロキシ未設定でも行は省略せず 'no proxy' と明示する（「未設定」と「表示漏れ」を区別できる）。
  it('always includes Proxy with "no proxy" when unset', () => {
    const info: ExtendedSystemInfo = {
      cliVersion: '1.0.0',
      osPlatform: 'darwin',
      osArch: 'arm64',
      osRelease: '23.0.0',
      nodeVersion: 'v20.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: 'test-ide',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      baseUrl: undefined,
      gitCommit: undefined,
      proxy: undefined,
    };

    const fields = getSystemInfoFields(info);
    const proxyField = fields.find((f) => f.label === 'Proxy');
    expect(proxyField?.value).toBe('no proxy');
  });

  // 【補足】agentLoop（例: 'ink: legacy'）がある場合だけ Fast Model の直後に Agent Loop 行を出し、
  // 無い場合（Settings ダイアログ経由など）は行ごと省略することを検証する。
  it('includes the Agent Loop field after Fast Model when present', () => {
    const info: ExtendedSystemInfo = {
      cliVersion: '1.0.0',
      osPlatform: 'darwin',
      osArch: 'arm64',
      osRelease: '23.0.0',
      nodeVersion: 'v22.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: '',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
      agentLoop: 'ink: legacy',
    };

    const fields = getSystemInfoFields(info);
    const labels = fields.map((f) => f.label);
    expect(labels.indexOf(t('Agent Loop'))).toBe(
      labels.indexOf(t('Fast Model')) + 1,
    );
    expect(fields.find((f) => f.label === t('Agent Loop'))?.value).toBe(
      'ink: legacy',
    );
  });

  it('omits the Agent Loop field when absent', () => {
    const info: ExtendedSystemInfo = {
      cliVersion: '1.0.0',
      osPlatform: 'darwin',
      osArch: 'arm64',
      osRelease: '23.0.0',
      nodeVersion: 'v22.0.0',
      npmVersion: '10.0.0',
      sandboxEnv: 'no sandbox',
      modelVersion: 'test-model',
      selectedAuthType: 'test-auth',
      ideClient: '',
      sessionId: 'test-session-id',
      memoryUsage: '100 MB',
    };

    const fields = getSystemInfoFields(info);
    expect(fields.find((f) => f.label === t('Agent Loop'))).toBeUndefined();
  });
});
