/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカーが「どの HTTP ルートを受け付けるか」を決める
// ルート計画（managed-runtime-worker-routes.ts の resolveManagedRuntimeWorkerRoutePlan()）と、
// Shell パブリッシャー構成の導出（managed-workspace-activation.ts の resolveManagedShellPublisherMode()）
// をテストする。
//   1. 純粋関数としての単体テスト: boot バージョン・ケイパビリティダイジェスト・各種フラグの組み合わせ
//      ごとに、許可されるルート集合を固定（pin）する
//   2. 振る舞いの適合テスト（worker gate conformance）: 実ワーカーを起動して既知の全ルートを叩き、
//      ゲートを通過したルート集合が計画と完全一致することを確認する
// 計画とゲート、Express の実マウントがずれると、未実装ルートが公開されたり必要なルートが塞がれたり
// するため、その乖離を検出するのが目的。

import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MANAGED_TOOL_RESULT_ROUTES } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  resolveManagedRuntimeWorkerRoutePlan,
  type ManagedRuntimeWorkerRouteInput,
} from './managed-runtime-worker-routes.js';
import {
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
  resolveManagedShellPublisherMode,
} from './managed-workspace-activation.js';
import { MANAGED_TERMINAL_WORKER_ROUTE } from './managed-terminal-routes.js';
import { OWNED_MANAGED_RUNTIME_ROUTES } from './managed-runtime-attestation-contract.js';
import { MANAGED_CONTEXT_WORKER_ROUTES } from './managed-context-worker.js';
import { MANAGED_RUNTIME_PROVIDER_ROUTE } from './managed-runtime-provider-protocol.js';
import { MANAGED_RUNTIME_TOOL_V4_ROUTES } from './managed-runtime-tool-v4-routes.js';
import {
  MANAGED_EXTENSION_RETIRE_ROUTE,
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  MANAGED_EXTENSION_UPLOAD_ROUTE,
} from './managed-extension-runtime.js';
import { MANAGED_EXTENSION_COMMAND_ROUTE } from './managed-extension-command-runtime.js';
import {
  MANAGED_CSI_ACK_ROUTE,
  MANAGED_CSI_ATTEST_ROUTE,
  MANAGED_CSI_DRAIN_ROUTE,
} from './managed-csi-worker.js';
import {
  MANAGED_OBSERVATION_PULL_ROUTE,
  MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
  MANAGED_SHELL_PUBLISHER_ROUTE,
} from './managed-shell-publisher.js';
import { PUBLICATION_INSTALL_ROUTE } from './remote-shell-result-publication.js';
import { EXTERNAL_PUBLICATION_ROUTES } from './managed-external-publication.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';

// 【補足】PLAIN_DIGEST は既知のどのケイパビリティにも一致しないダミーのダイジェスト（最小構成用）。
// SSH_ROUTE はテスト専用の架空ルート。Object.freeze() は実行時にオブジェクトを変更不可にする
// （Java の Collections.unmodifiable* に近い。浅い凍結のみ）。
const PLAIN_DIGEST =
  'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SSH_ROUTE = Object.freeze({
  method: 'POST',
  path: '/internal/managed-runtime/v3/ssh-test',
});
const EXTENSION_ROUTES = [
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  MANAGED_EXTENSION_UPLOAD_ROUTE,
  MANAGED_EXTENSION_RETIRE_ROUTE,
  MANAGED_EXTENSION_COMMAND_ROUTE,
];
const CSI_ROUTES = [
  MANAGED_CSI_ATTEST_ROUTE,
  MANAGED_CSI_DRAIN_ROUTE,
  MANAGED_CSI_ACK_ROUTE,
];

// 【補足】ルートを "METHOD /path" 文字列に変換し、keys() は重複除去（Set）とソートを行う。
// 順序や重複に左右されずにルート集合を toEqual で比較するための正規化。
const routeKey = (route: { method: string; path: string }) =>
  `${route.method} ${route.path}`;
const keys = (routes: ReadonlyArray<{ method: string; path: string }>) =>
  [...new Set(routes.map(routeKey))].sort();

// 【補足】ルート計画の入力を作るヘルパー。既定値は boot v2・プレーンダイジェスト・全機能オフで、
// `Partial<T>`（全プロパティを省略可能にした型）で渡された項目だけをスプレッド構文で上書きする。
function planInput(
  overrides: Partial<ManagedRuntimeWorkerRouteInput> = {},
): ManagedRuntimeWorkerRouteInput {
  return {
    bootVersion: 2,
    capabilityDigest: PLAIN_DIGEST,
    managedExtensions: false,
    csi: false,
    capturePublisher: false,
    remotePublishers: false,
    publication: false,
    ...overrides,
  };
}

// 【補足】ダイジェストと各フラグの組み合わせごとに、Shell パブリッシャー構成（常駐か、アクティベーション
// 必須か、リモート/ローカルのパブリッシャー有無、インストールルートを設置するか）を表形式で固定する。
// `as const` を付けると配列がタプル（各要素の型が固定）として推論され、it.each の引数型が正確になる。
describe('resolveManagedShellPublisherMode', () => {
  it.each([
    // digest, extensions, capture, remotePublishers, expected
    // （各行の並び: ダイジェスト, 拡張機能, キャプチャ, リモートパブリッシャー, 期待値）
    [
      WORKSPACE_CAPABILITY_DIGEST,
      false,
      false,
      false,
      {
        resident: false,
        requiresActivation: true,
        remotePublisher: true,
        publisher: true,
        installRoute: true,
      },
    ],
    [
      RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
      true,
      false,
      false,
      {
        resident: true,
        requiresActivation: true,
        remotePublisher: false,
        publisher: false,
        installRoute: false,
      },
    ],
    [
      PLAIN_DIGEST,
      true,
      false,
      false,
      {
        resident: false,
        requiresActivation: true,
        remotePublisher: true,
        publisher: true,
        installRoute: true,
      },
    ],
    [
      MEASURED_WORKSPACE_CAPABILITY_DIGEST,
      false,
      true,
      false,
      {
        resident: false,
        requiresActivation: true,
        remotePublisher: false,
        publisher: true,
        installRoute: false,
      },
    ],
    [
      PLAIN_DIGEST,
      false,
      false,
      true,
      {
        resident: false,
        requiresActivation: false,
        remotePublisher: false,
        publisher: true,
        installRoute: false,
      },
    ],
    [
      RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
      false,
      false,
      false,
      {
        resident: true,
        requiresActivation: true,
        remotePublisher: false,
        publisher: false,
        installRoute: false,
      },
    ],
  ] as const)(
    'pins the publisher surface for %s (ext=%s capture=%s remote=%s)',
    (
      digest,
      managedExtensions,
      capturePublisher,
      remotePublishers,
      expected,
    ) => {
      expect(
        resolveManagedShellPublisherMode({
          capabilityDigest: digest,
          managedExtensions,
          capturePublisher,
          remotePublishers,
        }),
      ).toEqual(expected);
    },
  );
});

// 【補足】ルート計画の単体テスト。base はコンテキストワーカーの基本ルートで、boot v2 の全構成に含まれる。
describe('resolveManagedRuntimeWorkerRoutePlan', () => {
  const base = keys(MANAGED_CONTEXT_WORKER_ROUTES);

  // 【補足】boot v1（旧形式）ではアテステーション系の所有ルートとプロバイダールートだけを許可する。
  it('boot v1 admits exactly the owned v2 routes and the provider route', () => {
    const plan = resolveManagedRuntimeWorkerRoutePlan(
      planInput({ bootVersion: 1 }),
    );
    expect(keys(plan.routes)).toEqual(
      keys([...OWNED_MANAGED_RUNTIME_ROUTES, MANAGED_RUNTIME_PROVIDER_ROUTE]),
    );
  });

  // 【補足】boot v2 の各構成（[名前, 入力, 期待ルート集合]）を表形式で検証する。例えば
  // ワークスペースツール系ダイジェストではツール結果ルートとパブリケーションのインストールルートが、
  // 計測（measured）系ではツール v4 ルートが、ターミナル対応では端末ルートが追加される。
  it.each([
    ['plain minimal', planInput(), base],
    [
      'workspace tools',
      planInput({ capabilityDigest: WORKSPACE_CAPABILITY_DIGEST }),
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        PUBLICATION_INSTALL_ROUTE,
      ]),
    ],
    [
      'measured workspace tools',
      planInput({ capabilityDigest: MEASURED_WORKSPACE_CAPABILITY_DIGEST }),
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        ...MANAGED_RUNTIME_TOOL_V4_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        PUBLICATION_INSTALL_ROUTE,
      ]),
    ],
    [
      'terminal-capable measured workspace',
      planInput({
        capabilityDigest: MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
      }),
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        MANAGED_TERMINAL_WORKER_ROUTE,
        ...MANAGED_RUNTIME_TOOL_V4_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        PUBLICATION_INSTALL_ROUTE,
      ]),
    ],
    [
      'resident files only',
      planInput({ capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST }),
      base,
    ],
    [
      // The documented tightening: the install route was never mounted for
      // resident capability, so the plan no longer admits it either.
      // 文書化済みの締め付け: 常駐（resident）ケイパビリティではインストールルートが元々マウント
      // されていなかったため、計画でもそれを許可しなくなった。
      'resident with extensions',
      planInput({
        capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
        managedExtensions: true,
      }),
      keys([...MANAGED_CONTEXT_WORKER_ROUTES, ...EXTENSION_ROUTES]),
    ],
    [
      'plain with extensions',
      planInput({ managedExtensions: true }),
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        ...EXTENSION_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        PUBLICATION_INSTALL_ROUTE,
      ]),
    ],
    [
      'workspace with capture publisher',
      planInput({
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        capturePublisher: true,
      }),
      keys([...MANAGED_CONTEXT_WORKER_ROUTES, ...MANAGED_TOOL_RESULT_ROUTES]),
    ],
    [
      'workspace with external publication',
      planInput({
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        publication: true,
      }),
      // The main listener shares the publication channels with the
      // dedicated listener (#15685), so the plan gates them too.
      // メインリスナーは専用リスナーとパブリケーションのチャネルを共有している（#15685）ため、
      // 計画でもそれらをゲート対象に含める。
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        ...EXTERNAL_PUBLICATION_ROUTES,
      ]),
    ],
    [
      'workspace with remote publishers',
      planInput({
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        remotePublishers: true,
      }),
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        PUBLICATION_INSTALL_ROUTE,
        MANAGED_SHELL_PUBLISHER_ROUTE,
        MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
        MANAGED_OBSERVATION_PULL_ROUTE,
      ]),
    ],
    [
      'plain with remote publishers only',
      planInput({ remotePublishers: true }),
      keys([
        ...MANAGED_CONTEXT_WORKER_ROUTES,
        ...MANAGED_TOOL_RESULT_ROUTES,
        MANAGED_SHELL_PUBLISHER_ROUTE,
        MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
        MANAGED_OBSERVATION_PULL_ROUTE,
      ]),
    ],
    [
      'plain with CSI',
      planInput({ csi: true }),
      keys([...MANAGED_CONTEXT_WORKER_ROUTES, ...CSI_ROUTES]),
    ],
    [
      'plain with SSH',
      planInput({ sshRoute: SSH_ROUTE }),
      keys([...MANAGED_CONTEXT_WORKER_ROUTES, SSH_ROUTE]),
    ],
  ] as const)('%s', (_name, input, expected) => {
    expect(keys(resolveManagedRuntimeWorkerRoutePlan(input).routes)).toEqual(
      expected,
    );
  });
});

// Behavioral conformance: boot the real worker and probe every known route.
// The gate refuses with an empty-body 404; anything that passes the gate is
// distinguishable (Express 404 carries HTML, handlers carry JSON).
//
// 日本語
// 振る舞いの適合テスト: 実際のワーカーを起動し、既知のすべてのルートを叩いてみる。
// ゲートは空ボディの 404 で拒否する。ゲートを通過したものはそれと区別できる
// （Express の 404 は HTML を返し、ハンドラーは JSON を返す）。

const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'contracts',
      'managed-context-v1.fixtures.json',
    ),
    'utf8',
  ),
) as { boot: ManagedContextBoot };

// 【補足】UNIVERSE は探索対象となる全ルートの集合。どの構成でも許可されないはずの架空ルート
// （definitely-unknown）も含め、ゲートが余計なものを通さないことも確認する。
const UNIVERSE = keys([
  ...OWNED_MANAGED_RUNTIME_ROUTES,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  ...MANAGED_CONTEXT_WORKER_ROUTES,
  ...MANAGED_RUNTIME_TOOL_V4_ROUTES,
  MANAGED_TERMINAL_WORKER_ROUTE,
  ...MANAGED_TOOL_RESULT_ROUTES,
  ...EXTENSION_ROUTES,
  ...CSI_ROUTES,
  MANAGED_SHELL_PUBLISHER_ROUTE,
  MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
  MANAGED_OBSERVATION_PULL_ROUTE,
  PUBLICATION_INSTALL_ROUTE,
  SSH_ROUTE,
  { method: 'POST', path: '/internal/managed-runtime/v3/definitely-unknown' },
]);

// 【補足】起動したワーカーと一時ディレクトリを記録し、各テスト後に afterEach でまとめて後始末する。
// splice(0) は配列を空にしつつ中身を取り出すイディオム。
const openWorkers = new Set<ManagedRuntimeAttestationWorkerHandle>();
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all([...openWorkers].map((worker) => worker.close()));
  openWorkers.clear();
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

// 【補足】一時マウントルートを作成し、realpath で実パスに解決して返す（macOS の /tmp → /private/tmp の
// ようなシンボリックリンクによるパス不一致を避けるため）。
async function tempMountRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-route-plan-'));
  const real = await fs.promises.realpath(root);
  tempRoots.push(real);
  return real;
}

// 【補足】ワーカーを起動し、正しい認証ヘッダーで UNIVERSE の全ルートに '{}' を送信する。
// 「空ボディの 404」以外の応答（ハンドラーのエラー JSON でもよい）が返ったルートを「ゲート通過」と
// 数え、その集合が resolveManagedRuntimeWorkerRoutePlan() の結果と一致することを検証する。
async function probeWorker(
  boot: ManagedContextBoot | ManagedRuntimeWorkerBoot,
  input: ManagedRuntimeWorkerRouteInput,
): Promise<void> {
  const worker = await startManagedRuntimeAttestationWorker(boot);
  openWorkers.add(worker);
  const headers = {
    authorization: `Bearer ${boot.token}`,
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-qwen-managed-lease-id': boot.leaseId,
    'x-qwen-managed-lease-epoch': String(boot.epoch),
  };
  const passed: string[] = [];
  for (const key of UNIVERSE) {
    const [method, routePath] = key.split(' ');
    const response = await fetch(`${worker.ready.url}${routePath}`, {
      method,
      headers,
      body: '{}',
    });
    const body = await response.text();
    if (!(response.status === 404 && body === '')) passed.push(key);
  }
  const plan = resolveManagedRuntimeWorkerRoutePlan(input);
  // gate = plan, and every route the inventory expects mounted passes the
  // gate (mounts ⊆ gate): a mounted-but-gated route would land in the gated
  // set and break the equality.
  // ゲート = 計画、かつインベントリがマウントを期待するすべてのルートがゲートを通過すること
  // （マウント ⊆ ゲート）。マウントされているのにゲートで塞がれたルートがあれば、
  // それは拒否側の集合に入り、この等式が崩れる。
  expect(passed.sort()).toEqual(keys(plan.routes));
}

// 【補足】実ワーカーでのゲート適合テスト。boot v1（ManagedRuntimeWorkerBoot）と、boot v2
// （managed-context-v1 フィクスチャの ManagedContextBoot）の各ダイジェストで、通過ルートが計画と一致するか。
describe('worker gate conformance', () => {
  it('boot v1 admits exactly the plan surface', async () => {
    const mountRoot = await tempMountRoot();
    const boot: ManagedRuntimeWorkerBoot = {
      type: 'boot',
      version: 1,
      token: fixtures.boot.token,
      runtimeInstanceId: fixtures.boot.runtimeInstanceId,
      runtimeIncarnation: fixtures.boot.runtimeIncarnation,
      leaseId: fixtures.boot.leaseId,
      epoch: fixtures.boot.epoch,
      provisionRequestId: fixtures.boot.provisionRequestId,
      tenantId: fixtures.boot.tenantId,
      workspaceId: fixtures.boot.workspaceId,
      workspaceGeneration: fixtures.boot.workspaceGeneration,
      workspaceCwd: mountRoot,
      capabilityDigest: PLAIN_DIGEST,
      isolationClass: 'session',
    };
    await probeWorker(boot, planInput({ bootVersion: 1 }));
  });

  it.each([
    ['plain', PLAIN_DIGEST],
    ['workspace', WORKSPACE_CAPABILITY_DIGEST],
    ['measured', MEASURED_WORKSPACE_CAPABILITY_DIGEST],
    ['terminal', MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST],
    ['resident', RESIDENT_WORKSPACE_CAPABILITY_DIGEST],
  ] as const)(
    'boot v2 %s admits exactly the plan surface',
    async (_name, capabilityDigest) => {
      const mountRoot = await tempMountRoot();
      const boot: ManagedContextBoot = {
        ...fixtures.boot,
        capabilityDigest,
        mountRoot,
      };
      await probeWorker(boot, planInput({ capabilityDigest }));
    },
  );
});
