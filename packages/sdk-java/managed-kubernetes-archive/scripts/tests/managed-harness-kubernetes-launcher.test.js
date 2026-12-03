/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: Hosted Harness Pod のエントリポイント harness-launcher.mjs
// （distribution/kubernetes/harness-launcher.mjs）のテスト。ランチャーは環境変数とシークレットファイルを
// 検証してから子プロセス `qwen serve --profile hosted-harness ...` を起動するスクリプトで、ここでは
// 1. 子プロセスに渡す引数・環境変数（Broker の URL とトークン）が正しいこと
// 2. Broker URL の欠落・旧変数名・不正な形式（HTTP、認証情報付き、パス付き、非正規表記）を
//    子プロセス起動前に「どの変数が悪いか」名指しで拒否すること
// 3. ランチャーが読む環境変数がすべて Kubernetes マニフェスト（harness-pool.yaml）で設定されていること
// を検証する。
// 【注意】このディレクトリはビルド・CI 対象外の保管用アーカイブ（managed-kubernetes-archive/README.md）。
// root は元の配置（リポジトリ直下の scripts/tests）を前提にリポジトリルートを指す計算になっており、
// 現在の配置のまま実行すると packages/managed-agent-server/... などのパスは解決できない。

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const kubernetes = path.join(
  root,
  'packages/managed-agent-server/distribution/kubernetes',
);
// 【補足】テスト対象のランチャーと、テスト用の Broker URL（正しい形式の例）。
const launcher = path.join(kubernetes, 'harness-launcher.mjs');
const brokerUrl = 'https://runtime-broker.example.internal';

// The launcher runs on import; these stand in for the Pod it expects.
// ランチャーは import した時点で実行される。以下のモックは、ランチャーが前提とする Pod 環境の代役である。
// 【補足】モックの意図:
// - node:process: Proxy 経由で state.process（テストごとに作り直す偽の env / exitCode）へ読み書きを委ねる。
// - node:console: console.error の出力を state.errors に溜め、エラーメッセージを検証できるようにする。
// - node:child_process: spawn を記録だけして実際には起動しない（once/kill を持つ偽の子プロセスを返す）。
// - node:fs/promises: mkdir は何もせず、readFile はシークレットファイル名に応じた固定値（末尾改行付き）を返す。
// vi.mock() の中から参照する state は、巻き上げ（hoist）に合わせて vi.hoisted() で先に作る。
const state = vi.hoisted(() => ({
  process: undefined,
  errors: [],
  spawned: [],
}));
vi.mock('node:process', () => ({
  default: new Proxy(
    {},
    {
      get: (_target, key) => state.process[key],
      set: (_target, key, value) => {
        state.process[key] = value;
        return true;
      },
    },
  ),
}));
vi.mock('node:console', () => ({
  default: { error: (message) => state.errors.push(message) },
}));
vi.mock('node:child_process', () => ({
  spawn: (command, args, options) => {
    state.spawned.push({ command, args, env: options.env });
    return { once() {}, kill() {} };
  },
}));
vi.mock('node:fs/promises', () => ({
  mkdir: async () => undefined,
  readFile: async (file) =>
    ({
      'harness-token': 'harness-secret\n',
      'broker-token': 'broker-secret\n',
      'model-api-key': 'model-secret\n',
    })[path.posix.basename(file)],
}));

// 【補足】毎回、正常に起動できる最小限の環境変数（インスタンス ID、capability ダイジェスト、Broker URL）に戻す。
beforeEach(() => {
  state.errors = [];
  state.spawned = [];
  state.process = {
    env: {
      PATH: '/usr/bin',
      QWEN_HOSTED_HARNESS_INSTANCE_ID: 'pod-uid-1',
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: `sha256:${'a'.repeat(64)}`,
      QWEN_MANAGED_RUNTIME_BROKER_URL: brokerUrl,
    },
    exitCode: undefined,
    on() {},
  };
});

// 【補足】ランチャーは import 時に一度だけ実行されるので、vi.resetModules() でモジュールキャッシュを消してから
// 動的 import し直すことで、テストごとに「起動」をやり直す。
async function launch() {
  vi.resetModules();
  await import(launcher);
}

// 【補足】正常系: qwen serve が期待どおりの引数（hosted-harness プロファイル、127.0.0.1:4170、ワークスペース）で
// 1 回だけ起動され、Broker URL とトークンは環境変数で渡し（コマンドライン引数には秘密を載せない。ps で見えるため）、
// 渡した BROKER 系の環境変数はすべて serve.ts が起動直後に process.env から削除するものであることを確認する。
it('hands qwen serve only Broker variables that serve removes from its environment', async () => {
  await launch();

  expect(state.errors).toEqual([]);
  expect(state.process.exitCode).toBeUndefined();
  expect(state.spawned).toHaveLength(1);
  const [{ command, args, env }] = state.spawned;
  // serve.ts deletes both unconditionally; the profile is what makes
  // validateHostedHarnessProfile accept them, and a launch without it exits
  // instead of starting a default daemon.
  // serve.ts は両方の変数を無条件に削除する。プロファイル指定があるからこそ validateHostedHarnessProfile が
  // それらを受け入れるのであり、プロファイル無しで起動すると既定のデーモンを起動せずに終了する。
  expect(command).toBe('/usr/local/bin/qwen');
  expect(args).toEqual([
    'serve',
    '--profile',
    'hosted-harness',
    '--http-bridge',
    '--no-web',
    '--hostname',
    '127.0.0.1',
    '--port',
    '4170',
    '--workspace',
    '/var/run/qwen/workspace',
  ]);
  expect(env.QWEN_MANAGED_RUNTIME_BROKER_URL).toBe(brokerUrl);
  expect(env.QWEN_MANAGED_RUNTIME_BROKER_TOKEN).toBe('broker-secret');
  expect(args.join(' ')).not.toContain('broker-secret');
  // Anything left in the serve process environment reaches every process it starts.
  // serve プロセスの環境変数に残ったものは、serve が起動するすべてのプロセスに引き継がれてしまう。
  // 【補足】そこで serve.ts のソースから `delete process.env['...']` を正規表現で抜き出し、
  // 渡した BROKER 系の変数がすべて削除対象に含まれていることを確認する（トークンの子孫プロセスへの漏洩防止）。
  const removed = [
    ...readFileSync(
      path.join(root, 'packages/cli/src/commands/serve.ts'),
      'utf8',
    ).matchAll(/delete process\.env\['([A-Z0-9_]+)'\]/g),
  ].map((match) => match[1]);
  const brokerKeys = Object.keys(env).filter((key) => key.includes('BROKER'));
  expect(brokerKeys.length).toBeGreaterThan(0);
  for (const key of brokerKeys) expect(removed).toContain(key);
});

// 【補足】Broker URL が無ければ子プロセスを起動せず、変数名を示したエラーで終了コード 1 にする。
it('names a missing Broker URL', async () => {
  delete state.process.env.QWEN_MANAGED_RUNTIME_BROKER_URL;
  await launch();

  expect(state.process.exitCode).toBe(1);
  expect(state.spawned).toHaveLength(0);
  expect(state.errors).toEqual([
    'The pool requires a Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
  ]);
});

// The v0.26.1 manifest sets the old name, which nothing reads any more.
// v0.26.1 のマニフェストは旧変数名を設定しているが、それを読むものはもう無い。
// 【補足】旧名（QWEN_HOSTED_HARNESS_BROKER_URL）だけが設定されていたら、改名が必要だと案内するエラーにする。
it('names the rename for a manifest that sets the old Broker URL name', async () => {
  delete state.process.env.QWEN_MANAGED_RUNTIME_BROKER_URL;
  state.process.env.QWEN_HOSTED_HARNESS_BROKER_URL = brokerUrl;
  await launch();

  expect(state.process.exitCode).toBe(1);
  expect(state.spawned).toHaveLength(0);
  expect(state.errors).toEqual([
    'The pool requires a Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL; rename QWEN_HOSTED_HARNESS_BROKER_URL in the Deployment.',
  ]);
});

// 【補足】スキーム無しなど URL として解析できない値は「有効な URL が必要」というエラーにする。
it('names a Broker URL that does not parse', async () => {
  state.process.env.QWEN_MANAGED_RUNTIME_BROKER_URL =
    'runtime-broker.example.internal';
  await launch();

  expect(state.process.exitCode).toBe(1);
  expect(state.spawned).toHaveLength(0);
  expect(state.errors).toEqual([
    'The pool requires a valid Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
  ]);
});

// 【補足】HTTP（平文）、ユーザー名・パスワード付き、クエリ（?token=）付き、フラグメント（#）付きの URL は、
// 秘密情報の漏洩や盗聴の恐れがあるため「HTTPS の Broker URL が必要」として拒否する。
it.each([
  'http://runtime-broker.example.internal',
  'https://user@runtime-broker.example.internal',
  'https://user:secret@runtime-broker.example.internal',
  'https://runtime-broker.example.internal/?token=x',
  'https://runtime-broker.example.internal/#x',
])('refuses %s as a Broker URL', async (url) => {
  state.process.env.QWEN_MANAGED_RUNTIME_BROKER_URL = url;
  await launch();

  expect(state.process.exitCode).toBe(1);
  expect(state.spawned).toHaveLength(0);
  expect(state.errors).toEqual([
    'The pool requires an HTTPS Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
  ]);
});

// 【補足】パス付き（/broker）の URL は qwen serve が起動時に拒否するので、ランチャーで先に「オリジンのみ」を要求する。
it('refuses a Broker URL with a path, which qwen serve refuses at boot', async () => {
  state.process.env.QWEN_MANAGED_RUNTIME_BROKER_URL = `${brokerUrl}/broker`;
  await launch();

  expect(state.process.exitCode).toBe(1);
  expect(state.spawned).toHaveLength(0);
  expect(state.errors).toEqual([
    'The pool requires an origin-only Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
  ]);
});

// The Harness resolver also requires a canonical spelling; the launcher must
// refuse it here (naming the variable) rather than let the child exit at boot.
// Harness 側のリゾルバーも正規の表記を要求する。子プロセスを起動時に終了させるのではなく、
// ランチャーがここで（変数名を示して）拒否しなければならない。
// 【補足】例: 末尾ドット付きホスト名、8 進数表記の IP（0177.0.0.1）、省略形の IP（127.1）。
it.each([
  'https://runtime-broker.example.internal.:8443',
  'https://0177.0.0.1:8443',
  'https://127.1:8443',
])('refuses non-canonical Broker URL %s before spawning', async (url) => {
  state.process.env.QWEN_MANAGED_RUNTIME_BROKER_URL = url;
  await launch();

  expect(state.process.exitCode).toBe(1);
  expect(state.spawned).toHaveLength(0);
  expect(state.errors).toEqual([
    'The pool requires a canonical Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
  ]);
});

// 【補足】ランチャーのソースから process.env.XXX を正規表現で抜き出し、そのすべてが harness-pool.yaml の
// harness コンテナの env に設定されていることを確認する（マニフェストの設定漏れで Pod が起動失敗するのを防ぐ）。
// ただし改名案内のためだけに読む旧変数名（retired）は、逆にマニフェストに設定されていてはならない。
it('sets every variable the launcher reads in the Harness container', () => {
  const read = new Set(
    [
      ...readFileSync(launcher, 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g),
    ].map((match) => match[1]),
  );
  const pool = parse(
    readFileSync(path.join(kubernetes, 'harness-pool.yaml'), 'utf8'),
  );
  const harness = pool.spec.template.spec.containers.find(
    (container) => container.name === 'harness',
  );
  const set = harness.env.map((variable) => variable.name);
  expect(read).toContain('QWEN_MANAGED_RUNTIME_BROKER_URL');
  // Read only to name the rename for an older manifest.
  // 古いマニフェスト向けに改名を案内するためだけに読む変数。
  const retired = ['QWEN_HOSTED_HARNESS_BROKER_URL'];
  for (const name of retired) {
    expect(read).toContain(name);
    expect(set).not.toContain(name);
  }
  for (const name of read) {
    if (!retired.includes(name)) expect(set).toContain(name);
  }
});
