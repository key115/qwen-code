/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sandbox-backends.ts（レビュー対象コードを実行する隔離バックエンドの選択）のテスト。
//   - requestedSandboxBackend: 運用者の環境変数 QWEN_REVIEW_SANDBOX_BACKEND の解釈（リポジトリの .env 由来は無視）
//   - buildReviewBackendPlan: firecracker / vfkit / provider-vm ごとの前提条件チェック（不足を missing に列挙）
//   - selectReviewSandboxBackend: 実行クラス（sandbox-trust.ts の判定結果）に応じた選択と、格下げしない fail-closed 動作
// 本体の利用元は lib/sandboxed-exec.ts の sandboxVerdict()。ここで選択を誤ると、ハードウェア隔離が必要な
// 信頼できないコードを共有カーネルのコンテナで動かしてしまうため、拒否（refused）側の検証が多い。
import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReviewBackendPlan,
  probeHostReviewBackends,
  requestedSandboxBackend,
  selectReviewSandboxBackend,
  type ReviewBackendProbe,
} from './sandbox-backends.js';

// 【補足】ホストに何もない状態の ReviewBackendProbe を作り、必要な項目だけ overrides で上書きするテスト用ファクトリー。
// `Partial<T>` は T の全プロパティを省略可能にした型、`...overrides` はスプレッド構文で後ろの値が優先される。
// 実際のホストを調べる probeHostReviewBackends() を使わないので、OS に依存せず全分岐を検証できる。
const emptyProbe = (
  overrides: Partial<ReviewBackendProbe> = {},
): ReviewBackendProbe => ({
  platform: 'linux',
  arch: 'x64',
  hasKvm: false,
  hasFirecracker: false,
  hasJailer: false,
  hasVfkit: false,
  hasSandboxExec: false,
  ...overrides,
});

// 【補足】第 2 引数 fileSourced は「その環境変数がファイル（.env）由来か」を返す関数。本番では
// config/environment.ts の isFileSourcedEnvKey が既定値。ここでは関数を差し替えて、
// 有効値の正規化（大文字 → 小文字）、不正値の 'auto' への丸め、.env 由来の値の無視を確認する。
describe('requestedSandboxBackend', () => {
  it('parses valid operator values and ignores repository .env values', () => {
    expect(
      requestedSandboxBackend(
        { QWEN_REVIEW_SANDBOX_BACKEND: 'firecracker' },
        () => false,
      ),
    ).toBe('firecracker');
    expect(
      requestedSandboxBackend(
        { QWEN_REVIEW_SANDBOX_BACKEND: 'PROVIDER-VM' },
        () => false,
      ),
    ).toBe('provider-vm');
    expect(
      requestedSandboxBackend(
        { QWEN_REVIEW_SANDBOX_BACKEND: 'bogus' },
        () => false,
      ),
    ).toBe('auto');
    expect(
      requestedSandboxBackend(
        { QWEN_REVIEW_SANDBOX_BACKEND: 'container' },
        (k) => k === 'QWEN_REVIEW_SANDBOX_BACKEND',
      ),
    ).toBe('auto');
  });
});

// 【補足】バックエンドごとの前提条件。不足していれば ready: false と missing の一覧（エラー表示用）を返す。
describe('buildReviewBackendPlan', () => {
  it('validates firecracker Linux KVM + jailer + kernel/rootfs prerequisites', () => {
    const missing = buildReviewBackendPlan('firecracker', emptyProbe());
    expect(missing.ready).toBe(false);
    expect(missing.missing).toEqual(
      expect.arrayContaining([
        '/dev/kvm',
        'firecracker',
        'jailer',
        'QWEN_REVIEW_VM_KERNEL',
        'QWEN_REVIEW_VM_ROOTFS',
      ]),
    );

    const ready = buildReviewBackendPlan(
      'firecracker',
      emptyProbe({
        platform: 'linux',
        hasKvm: true,
        hasFirecracker: true,
        hasJailer: true,
        firecrackerKernel: '/opt/vm/vmlinux',
        firecrackerRootfs: '/opt/vm/rootfs.ext4',
      }),
    );
    expect(ready.ready).toBe(true);
    expect(ready.missing).toEqual([]);
  });

  it('validates vfkit macOS Apple Silicon + Seatbelt prerequisites', () => {
    const ready = buildReviewBackendPlan(
      'vfkit',
      emptyProbe({
        platform: 'darwin',
        arch: 'arm64',
        hasVfkit: true,
        hasSandboxExec: true,
        vfkitKernel: '/opt/vm/Image',
        vfkitRootfs: '/opt/vm/rootfs.img',
      }),
    );
    expect(ready.ready).toBe(true);

    const x64Mac = buildReviewBackendPlan(
      'vfkit',
      emptyProbe({
        platform: 'darwin',
        arch: 'x64',
        hasVfkit: true,
        hasSandboxExec: true,
        vfkitKernel: '/opt/vm/Image',
        vfkitRootfs: '/opt/vm/rootfs.img',
      }),
    );
    expect(x64Mac.ready).toBe(false);
    expect(x64Mac.missing).toContain('darwin-arm64-host');
  });

  // 【補足】provider-vm の検証。fcsandbox の既定・汎用テンプレート（外部ネットワークへ出られる可能性がある）は拒否し、
  // 明示的な VPC 隔離テンプレートのみ許可する。エンドポイントは https 必須。
  // 途中の probeHostReviewBackends の確認は、カーネル / rootfs にディレクトリを指定しても「読めるファイル」と
  // 見なさない（undefined になる）ことを検証している。
  it('rejects fcsandbox default template and accepts explicit VPC-isolated template or aliyun-ecs', () => {
    const defaultTpl = buildReviewBackendPlan(
      'provider-vm',
      emptyProbe({
        providerVmDriver: 'fcsandbox',
        providerVmEndpoint: 'https://sandbox.example',
        providerVmTemplate: 'default',
      }),
    );
    expect(defaultTpl.ready).toBe(false);
    expect(defaultTpl.missing[0]).toContain('non-default');

    for (const disallowed of [
      'default',
      'BASE',
      'python',
      'code-interpreter',
      'bad name',
    ]) {
      const tpl = buildReviewBackendPlan(
        'provider-vm',
        emptyProbe({
          providerVmDriver: 'fcsandbox',
          providerVmEndpoint: 'https://sandbox.example',
          providerVmTemplate: disallowed,
        }),
      );
      expect(tpl.ready).toBe(false);
    }

    const badEndpoint = buildReviewBackendPlan(
      'provider-vm',
      emptyProbe({
        providerVmDriver: 'aliyun-ecs',
        providerVmEndpoint: 'http://insecure.example',
      }),
    );
    expect(badEndpoint.ready).toBe(false);

    const probeWithDir = probeHostReviewBackends(
      {
        QWEN_REVIEW_VM_KERNEL: tmpdir(),
        QWEN_REVIEW_VM_ROOTFS: tmpdir(),
      },
      () => false,
    );
    expect(probeWithDir.firecrackerKernel).toBeUndefined();
    expect(probeWithDir.vfkitRootfs).toBeUndefined();

    const isolatedTpl = buildReviewBackendPlan(
      'provider-vm',
      emptyProbe({
        providerVmDriver: 'fcsandbox',
        providerVmEndpoint: 'https://sandbox.example',
        providerVmTemplate: 'review-vpc-no-egress-v1',
      }),
    );
    expect(isolatedTpl.ready).toBe(true);

    const ecs = buildReviewBackendPlan(
      'provider-vm',
      emptyProbe({
        providerVmDriver: 'aliyun-ecs',
        providerVmEndpoint: 'https://ecs.cn-hangzhou.aliyuncs.com',
      }),
    );
    expect(ecs.ready).toBe(true);
  });
});

// 【補足】選択の戻り値は kind で区別する判別可能なユニオン型（discriminated union）。
// `if (x.kind === 'refused')` の中では TypeScript が型を絞り込み、reason / checked などその種類固有の
// プロパティに安全にアクセスできる（Java の instanceof + キャストを型システムが自動で行うイメージ）。
//   - container: 共有カーネルで良い実行（trusted-shared-kernel）をコンテナで実行
//   - hardware-planned: ハードウェア隔離の前提は揃っているが、実行用ブリッジは未接続
//   - hardware-bridge: 前提が揃い、ゲスト実行ブリッジの UNIX ドメインソケット（UDS）も有効
//   - refused: 条件を満たせないので実行を拒否（ホストやコンテナへの格下げはしない）
describe('selectReviewSandboxBackend', () => {
  it('selects container for trusted-shared-kernel when available and refuses without host downgrade when absent', () => {
    const ok = selectReviewSandboxBackend({
      executionClass: 'trusted-shared-kernel',
      containerRuntime: 'docker',
      hostProbe: emptyProbe(),
    });
    expect(ok).toEqual({
      kind: 'container',
      backend: 'container',
      runtime: 'docker',
      executionClass: 'trusted-shared-kernel',
    });

    const refused = selectReviewSandboxBackend({
      executionClass: 'trusted-shared-kernel',
      containerRuntime: null,
      hostProbe: emptyProbe(),
    });
    expect(refused.kind).toBe('refused');
  });

  // 【補足】hardware-isolated が必要な実行では、運用者がコンテナを明示要求しても拒否する（checked は空 = 候補を試していない）。
  // macOS arm64 で何も揃っていない場合は、vfkit → provider-vm の順に試して両方不足と報告することも確認する。
  it('never downgrades hardware-isolated to container even when Docker and provider-vm are ready', () => {
    const forcedContainer = selectReviewSandboxBackend({
      executionClass: 'hardware-isolated',
      requestedBackend: 'container',
      containerRuntime: 'docker',
      hostProbe: emptyProbe({
        providerVmDriver: 'fcsandbox',
        providerVmEndpoint: 'https://sandbox.example',
        providerVmTemplate: 'review-vpc-no-egress-v1',
      }),
    });
    expect(forcedContainer.kind).toBe('refused');
    if (forcedContainer.kind === 'refused') {
      expect(forcedContainer.reason).toContain(
        'shared-kernel containers cannot run',
      );
      expect(forcedContainer.checked).toEqual([]);
    }

    const missingHardware = selectReviewSandboxBackend({
      executionClass: 'hardware-isolated',
      containerRuntime: 'docker',
      hostProbe: emptyProbe({ platform: 'darwin', arch: 'arm64' }),
    });
    expect(missingHardware.kind).toBe('refused');
    if (missingHardware.kind === 'refused') {
      expect(missingHardware.checked.map((c) => c.backend)).toEqual([
        'vfkit',
        'provider-vm',
      ]);
    }
  });

  it('prefers host-native hardware backend before provider-vm and reports hardware-planned when ready', () => {
    const sel = selectReviewSandboxBackend({
      executionClass: 'hardware-isolated',
      containerRuntime: 'docker',
      hostProbe: emptyProbe({
        platform: 'linux',
        hasKvm: true,
        hasFirecracker: true,
        hasJailer: true,
        firecrackerKernel: '/opt/vm/vmlinux',
        firecrackerRootfs: '/opt/vm/rootfs.ext4',
        providerVmDriver: 'aliyun-ecs',
        providerVmEndpoint: 'https://ecs.example',
      }),
    });
    expect(sel.kind).toBe('hardware-planned');
    if (sel.kind === 'hardware-planned') {
      expect(sel.backend).toBe('firecracker');
      expect(sel.plan.ready).toBe(true);
    }
  });

  // 【補足】次のテストで作った一時ディレクトリと待ち受けサーバーを afterEach で必ず片付ける。
  // splice(0) は配列を空にしつつ中身を取り出す書き方。server.close() はコールバック形式なので Promise で包んで await する。
  const dirs: string[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  // 【補足】node:net の createServer().listen(パス) で本物の UNIX ドメインソケットを作り、ブリッジのソケット検証
  // （validateBridgeSocketEndpoint）を通ることを確認する。存在しないソケットなら 'bridge socket invalid' で拒否。
  // Windows では UDS のパス形式が異なるためスキップする。/tmp を直接使うのは、ソケットパスの長さ制限（約 104〜108 バイト）を
  // 超えないため【推測】。
  it.skipIf(process.platform === 'win32')(
    'returns hardware-bridge when host microVM prerequisites AND a valid UDS bridge socket are ready, and refuses invalid sockets',
    async () => {
      const dir = mkdtempSync(join('/tmp', 'qvm-sel-'));
      dirs.push(dir);
      const sock = join(dir, 'fc.sock');
      const srv = createServer();
      servers.push(srv);
      await new Promise<void>((r) => srv.listen(sock, r));

      const bridge = selectReviewSandboxBackend({
        executionClass: 'hardware-isolated',
        containerRuntime: 'docker',
        hostProbe: emptyProbe({
          platform: 'linux',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: sock,
          workerPidFile: '/run/fc.pid',
        }),
      });
      expect(bridge.kind).toBe('hardware-bridge');
      if (bridge.kind === 'hardware-bridge') {
        expect(bridge.backend).toBe('firecracker');
        expect(bridge.socketPath).toBe(sock);
        expect(bridge.workerPidFile).toBe('/run/fc.pid');
      }

      const missingSock = selectReviewSandboxBackend({
        executionClass: 'hardware-isolated',
        containerRuntime: 'docker',
        hostProbe: emptyProbe({
          platform: 'linux',
          hasKvm: true,
          hasFirecracker: true,
          hasJailer: true,
          firecrackerKernel: '/opt/vm/vmlinux',
          firecrackerRootfs: '/opt/vm/rootfs.ext4',
          bridgeSocketPath: join(dir, 'does-not-exist.sock'),
        }),
      });
      expect(missingSock.kind).toBe('refused');
      if (missingSock.kind === 'refused') {
        expect(missingSock.reason).toContain('bridge socket invalid');
      }
    },
  );
});
