/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-bootstrap.ts を使うテスト用の共通ヘルパー。
// Managed Runtime のブートストラップはホストの /etc/machine-id（安定したホスト識別子）を
// 必要とするため、それが無い CI 環境やコンテナでもテストが動くよう、読み取りを固定値に差し替える。
// 利用元: managed-runtime-bootstrap.process.test.ts、managed-workspace-upload.test.ts。

import { promises as fs } from 'node:fs';
import { vi } from 'vitest';

export const MACHINE_ID = '/etc/machine-id';
// 【補足】テストで返す固定のマシン ID（32 桁の16進。実際の machine-id と同じ形式）。
export const PINNED_MACHINE_ID = '0123456789abcdef0123456789abcdef';

// The runtime refuses without a stable host identity; pin the host file so
// in-process suites run on hosts that do not provide one.
// ランタイムは安定したホスト識別子が無いと動作を拒否する。ホスト側のファイルを固定値にして、
// それを持たないホストでもプロセス内テストスイートを実行できるようにする。
// 【補足】vi.spyOn で fs.promises.readFile を差し替え、/etc/machine-id のときだけ固定値を返し、
// それ以外のパスは元の readFile（delegateReadFile）に委譲する（部分モック）。
// 差し替えの解除は各テスト側の vi.restoreAllMocks() 等に任せている【推測】。
export function pinHostMachineId(): void {
  const delegateReadFile = fs.readFile;
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
    if (String(args[0]) === MACHINE_ID) return PINNED_MACHINE_ID;
    return delegateReadFile(...args);
  });
}
