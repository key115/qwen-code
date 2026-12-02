/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedGithubAdapter } from '@qwen-code/channel-github';
import type { ManagedGithubAdapterDeps } from '@qwen-code/channel-github';
import type { ManagedChannelControlPlane } from '@qwen-code/channel-base';
import { parseChannelConfig } from './config-utils.js';

// The production policy path, end to end: the REAL parseChannelConfig output
// (which always injects privatePolicy/senderPolicy/groupPolicy defaults) plus
// the pre-parse entry handed to the REAL adapter. The round-3 config-only
// groupPolicy guard was dead here because the injected defaults made its
// `=== undefined` conditions never true; these cases pin the raw-entry fix.
// 本番のポリシー判定を端から端まで通す。
// 実際の parseChannelConfig は privatePolicy、senderPolicy、groupPolicy の既定値を常に補う。
// その出力と解析前の項目を実際のアダプターに渡す。
// 第3回の設定値だけを見る groupPolicy の確認は、補われた値で === undefined が常に偽になり機能しなかった。
// ここでは生の項目を使う修正を検証する。
//
// 【補足】このファイルの役割: マネージド GitHub チャネルのアクセス制御ポリシー（誰の Issue/PR コメントに反応するか）が、
// 実際の config-utils.ts の parseChannelConfig() と実際の ManagedGithubAdapter（@qwen-code/channel-github）を
// 組み合わせたときに正しく決まるかを検証する結合テスト。managed-github.test.ts はアダプターをモックにするので、
// 解析層とアダプターの間の受け渡し（parsed と rawConfig の 2 つを渡す設計）はこちらで確認する。

// 【補足】テストごとに一時ディレクトリを作り、QWEN_HOME（状態保存先）と各アダプターの cwd に使う。
// afterEach で splice(0) により配列を空にしつつ全ディレクトリを削除する。
const tempDirs: string[] = [];
function tempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'managed-github-policy-'));
  tempDirs.push(dir);
  return dir;
}
beforeEach(() => {
  vi.stubEnv('QWEN_HOME', tempCwd());
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// 【補足】解析済み設定（parsed）と解析前の生の設定（raw）から実際のアダプターを作る。
// pollLoop: false でポーリングを開始させず、コンストラクターで計算されたポリシーだけを観察する。
function adapterFor(
  parsed: Record<string, unknown>,
  raw: Record<string, unknown>,
): ManagedGithubAdapter {
  // The policy is computed in the constructor; connect (and thus the client /
  // control plane) is never reached, so empty collaborators suffice.
  // ポリシーはコンストラクターで計算する。
  // connect を呼ばずクライアントや制御プレーンにも達しないので、空の代替実装で足りる。
  return new ManagedGithubAdapter({
    name: 'gh',
    cwd: tempCwd(),
    config: parsed,
    rawConfig: raw,
    controlPlane: {} as ManagedChannelControlPlane,
    deps: {} as ManagedGithubAdapterDeps,
    pollLoop: false,
  });
}

describe('managed GitHub policy through the real parse layer', () => {
  // 【補足】生の設定で groupPolicy: 'open' を指定したら、解析層が既定値を補った後でも
  // アダプターの senderPolicy が open（誰のコメントにも反応）になることを検証する。
  it('honors groupPolicy open from a parseChannelConfig result', async () => {
    const raw = { type: 'github', token: 'ghp_x', groupPolicy: 'open' };
    const parsed = (await parseChannelConfig('gh', raw)) as Record<
      string,
      unknown
    >;
    // The parse layer really does inject the managed policy defaults.
    // 実際に解析すると、管理用ポリシーの既定値が補われる。
    expect(parsed['privatePolicy']).toBeDefined();
    expect(parsed['senderPolicy']).toBeDefined();
    expect(adapterFor(parsed, raw).policy.senderPolicy).toBe('open');
  });

  // 【補足】allowedUsers だけを書いた設定は、許可リスト（allowlist）方式として alice を受け入れることを検証する。
  it('keeps an allowedUsers-only config admitting its senders', async () => {
    const raw = { type: 'github', token: 'ghp_x', allowedUsers: ['alice'] };
    const parsed = (await parseChannelConfig('gh', raw)) as Record<
      string,
      unknown
    >;
    const policy = adapterFor(parsed, raw).policy;
    expect(policy.senderPolicy).toBe('allowlist');
    expect(policy.allowedSenders).toEqual(['alice']);
  });

  // 【補足】未知の groupPolicy（'bogus'）は既定値で黙って置き換えず、アダプター生成時に例外にすることを検証する。
  it('refuses an unknown groupPolicy from a parseChannelConfig result', async () => {
    const raw = { type: 'github', token: 'ghp_x', groupPolicy: 'bogus' };
    const parsed = (await parseChannelConfig('gh', raw)) as Record<
      string,
      unknown
    >;
    expect(() => adapterFor(parsed, raw)).toThrow(/groupPolicy must be one of/);
  });

  // 【補足】Web Shell の設定エディターが保存する repoFilterMode: 'off'（リポジトリで絞り込まない）を受け付けることを検証する。
  it('starts a Web Shell off-mode repoFilter config without refusal', async () => {
    // The editor seeds repoFilterMode 'off' on save; it must not be refused.
    // エディターは保存時に repoFilterMode に off を入れる。
    // この値は拒否しない。
    const raw = { type: 'github', token: 'ghp_x', repoFilterMode: 'off' };
    const parsed = (await parseChannelConfig('gh', raw)) as Record<
      string,
      unknown
    >;
    expect(() => adapterFor(parsed, raw)).not.toThrow();
  });
});
