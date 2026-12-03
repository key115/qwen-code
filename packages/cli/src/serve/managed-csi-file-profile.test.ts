/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CSI_FILES_RETIREMENT_CAPABILITY_DIGEST,
  CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST,
  CSI_FILES_ACTIVITY_CAPABILITY_DIGEST,
  matchesCsiFilesProfile,
} from './managed-csi-file-profile.js';
import { parseManagedCsiBoot } from './managed-csi-envelope.js';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { registerManagedContextRoutes } from './managed-context-worker.js';
import {
  readManagedRuntimeContainerBoot,
  readManagedRuntimeWorkerBoot,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';

// 【補足】このファイルの役割: managed-csi-file-profile.ts（CSI ファイルワーカー用プロファイル名と
// ケイパビリティ・ダイジェストの対応表）と、それを使った「予約済みプロファイルの締め出し」のテスト。
// CSI ファイル系のダイジェストを持つ boot は専用のコンテナワーカー（managed-csi-file-worker.ts）
// だけが受け付けてよく、汎用の Managed Runtime ワーカー（managed-runtime-attestation-worker.ts）や
// managed-context-worker.ts の従来ルートでは、ディスク観測やポート待ち受けより前に拒否されなければならない。
// 締め出しが漏れると、権限モデルの異なるワーカーが非公開プロファイルの仕事を引き受けてしまう。
//
// 【補足】トップレベル await（モジュール直下の await）は ESM なので使える。fixture の boot を土台に、
// capabilityDigest だけを CSI ファイル用（retirement）に差し替えた各種 boot を用意する:
//   - privateContext: boot v2 相当の context
//   - legacyBoot: 旧形式 boot v1（satisfies で ManagedRuntimeWorkerBoot 型に合致することをコンパイル時に確認。
//     satisfies は型を広げずに適合だけチェックする構文で、Java には直接の対応がない）
//   - privateCsiBoot: managed-csi/1 の boot v3 に privateContext を入れたもの
const fixture = JSON.parse(
  await fs.readFile(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { boot: unknown };
const csiBoot = parseManagedCsiBoot(fixture.boot);
const privateContext = {
  ...csiBoot.context,
  capabilityDigest: CSI_FILES_RETIREMENT_CAPABILITY_DIGEST,
};
const legacyBoot = {
  type: 'boot',
  version: 1,
  token: privateContext.token,
  runtimeInstanceId: privateContext.runtimeInstanceId,
  runtimeIncarnation: privateContext.runtimeIncarnation,
  leaseId: privateContext.leaseId,
  epoch: privateContext.epoch,
  provisionRequestId: privateContext.provisionRequestId,
  tenantId: privateContext.tenantId,
  workspaceId: privateContext.workspaceId,
  workspaceGeneration: privateContext.workspaceGeneration,
  workspaceCwd: privateContext.mountRoot,
  capabilityDigest: CSI_FILES_RETIREMENT_CAPABILITY_DIGEST,
  isolationClass: 'session',
} satisfies ManagedRuntimeWorkerBoot;
const privateCsiBoot = { ...csiBoot, context: privateContext };
// 【補足】万一ワーカーが起動してしまった場合に後始末するための集合。afterEach で全て close する。
const workers = new Set<ManagedRuntimeAttestationWorkerHandle>();

// 【補足】各テスト後に起動済みワーカーを閉じ、vi.spyOn で差し替えたメソッドを元に戻す。
afterEach(async () => {
  await Promise.all([...workers].map((worker) => worker.close()));
  workers.clear();
  vi.restoreAllMocks();
});

describe('reserved private CSI file profile', () => {
  // 【補足】以下 3 つは「ダイジェスト定数 = マニフェスト JSON の SHA-256」であることを固定するテスト。
  // マニフェストの文字列（キー順含む）から再計算して定数と一致させることで、定数が手で書き換えられたり
  // マニフェストの内容とずれたりするのを防ぐ。あわせて matchesCsiFilesProfile が
  // プロファイル名とダイジェストの正しい組み合わせだけを true にすることも確認する。
  // ここは /3（activity）: /2 のダイジェストとの組み合わせや /2 の名前との組み合わせは false。
  it('pins activity diagnostics without upgrading earlier profile semantics', () => {
    const manifest = JSON.stringify({
      profile: 'csi-files-retirement/3',
      tools: ['read_file', 'write_file', 'edit'],
      fileHistory: true,
      invocationProtocol: 2,
      resultRetention: 'until-finalize',
      diagnostics: 'model-v1',
      activityDiagnostics: 'activity-v1',
    });
    expect(
      `sha256:${createHash('sha256').update(manifest).digest('hex')}`,
    ).toBe(CSI_FILES_ACTIVITY_CAPABILITY_DIGEST);
    expect(
      matchesCsiFilesProfile(
        'csi-files-retirement/3',
        CSI_FILES_ACTIVITY_CAPABILITY_DIGEST,
      ),
    ).toBe(true);
    expect(
      matchesCsiFilesProfile(
        'csi-files-retirement/2',
        CSI_FILES_ACTIVITY_CAPABILITY_DIGEST,
      ),
    ).toBe(false);
    expect(
      matchesCsiFilesProfile(
        'csi-files-retirement/3',
        CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST,
      ),
    ).toBe(false);
  });
  // 【補足】/2（diagnostics）のマニフェスト。/1 のダイジェストや /1 の名前との取り違えは false。
  it('pins the diagnostics manifest independently and refuses cross-version digests', () => {
    const manifest = JSON.stringify({
      profile: 'csi-files-retirement/2',
      tools: ['read_file', 'write_file', 'edit'],
      fileHistory: true,
      invocationProtocol: 2,
      resultRetention: 'until-finalize',
      diagnostics: 'model-v1',
    });
    expect(
      `sha256:${createHash('sha256').update(manifest).digest('hex')}`,
    ).toBe(CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST);
    expect(
      matchesCsiFilesProfile(
        'csi-files-retirement/2',
        CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST,
      ),
    ).toBe(true);
    expect(
      matchesCsiFilesProfile(
        'csi-files-retirement/2',
        CSI_FILES_RETIREMENT_CAPABILITY_DIGEST,
      ),
    ).toBe(false);
    expect(
      matchesCsiFilesProfile(
        'csi-files-retirement/1',
        CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST,
      ),
    ).toBe(false);
  });
  // 【補足】/1（retirement）のマニフェスト。専用ワーカー向けの基本プロファイル。
  it('pins the private manifest for the dedicated worker', () => {
    const manifest = JSON.stringify({
      profile: 'csi-files-retirement/1',
      tools: ['read_file', 'write_file', 'edit'],
      fileHistory: true,
      invocationProtocol: 2,
      resultRetention: 'until-finalize',
    });
    expect(
      `sha256:${createHash('sha256').update(manifest).digest('hex')}`,
    ).toBe(CSI_FILES_RETIREMENT_CAPABILITY_DIGEST);
  });

  // 【補足】標準入力（stdin）経由で boot を受け取る経路で、予約済みダイジェストの boot が拒否されること。
  // Readable.from で文字列からストリームを作り、実際の stdin 読み込みと同じ関数に渡している。
  // テスト名の $version は boot オブジェクトの version プロパティ（1 や 2）に置き換わる。
  it.each([legacyBoot, privateContext])(
    'rejects reserved stdin boot $version',
    async (boot) => {
      await expect(
        readManagedRuntimeWorkerBoot(Readable.from([JSON.stringify(boot)])),
      ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
    },
  );

  // 【補足】コンテナ用の boot ファイル（一時ディレクトリに書いた boot.json）経由の経路でも同様に拒否されること。
  it.each([legacyBoot, privateCsiBoot])(
    'rejects reserved container boot $version',
    async (boot) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'csi-guard-'));
      try {
        const bootPath = path.join(directory, 'boot.json');
        await fs.writeFile(bootPath, JSON.stringify(boot));
        await expect(readManagedRuntimeContainerBoot(bootPath)).rejects.toThrow(
          'Managed Runtime worker boot payload is invalid.',
        );
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
  );

  // 【補足】boot を直接渡してワーカーを起動する経路。拒否されるだけでなく、その「前」に
  // CSI マウントの観測（ManagedCsiMount.prototype.observe）も HTTP サーバーの待ち受け（Server.prototype.listen）も
  // 一切行われないことを vi.spyOn で確認する。observe は呼ばれたら失敗するようモックし、
  // listen は呼び出し回数の記録だけに使う。副作用を起こす前に拒否する（fail fast）ことが要件。
  // 第 4 引数は containerMode（コンテナモードで起動するか）。CSI boot（v3）のときだけ true にしている。
  it.each([legacyBoot, privateContext, privateCsiBoot])(
    'refuses direct boot $version before mount observation or a listener',
    async (boot) => {
      const observation = vi
        .spyOn(ManagedCsiMount.prototype, 'observe')
        .mockRejectedValue(new Error('Unexpected CSI mount observation.'));
      const listen = vi.spyOn(Server.prototype, 'listen');
      await expect(
        startManagedRuntimeAttestationWorker(
          boot,
          undefined,
          undefined,
          boot.version === 3,
        ).then((worker) => {
          workers.add(worker);
          return worker;
        }),
      ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
      expect(observation).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    },
  );

  // 【補足】managed-context-worker.ts の registerManagedContextRoutes（従来のルート登録関数）に
  // 非公開プロファイルの context を直接渡すと、isolationClass が session / workspace のどちらでも
  // 「専用ワーカーが必要」で例外になり、app.post によるルート登録が 1 つも行われないことを確認する。
  it.each(['session', 'workspace'] as const)(
    'rejects a direct legacy factory with %s isolation before registering routes',
    (isolationClass) => {
      const app = express();
      const post = vi.spyOn(app, 'post');
      expect(() =>
        registerManagedContextRoutes(app, {
          ...privateContext,
          isolationClass,
        }),
      ).toThrow('Private CSI file profile requires its dedicated worker.');
      expect(post).not.toHaveBeenCalled();
    },
  );
});
