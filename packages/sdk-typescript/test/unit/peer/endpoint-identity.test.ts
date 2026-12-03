/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PeerEndpoint } from '../../../src/peer/endpoint.js';
import * as identity from '../../../src/peer/identity.js';
import { makeTempRoot } from './helpers.js';

// 【補足】このファイルの役割: Linux で自プロセスの識別情報（PID 名前空間 ID、またはプロセス開始トークン）を
// 読めなかった場合に、PeerEndpoint.start が登録簿へレコードを公開せず 'registry-unwritable' で失敗することを検証する。
// これらの情報はレコードの生死判定（PID 再利用や別コンテナとの区別）に使われるため、欠けたレコードを出すと
// 他のセッションが誤って生存と判断したり削除したりしうる。失敗時には QWEN_HOME もソケットも作られないことも確認する。
//
// 【補足】vi.mock でモジュール identity.js を差し替える。importOriginal で本物を読み込み、2 関数だけを
// 「本物を呼ぶスパイ（vi.fn(actual.xxx)）」に包む。こうすると既定では本物と同じ動きで、
// テストごとに mockReturnValue(null) で「読めなかった」状況を作れる。vi.mock はファイル先頭へ巻き上げ（hoist）られる。
vi.mock('../../../src/peer/identity.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/peer/identity.js')>();
  return {
    ...actual,
    readPidNamespaceId: vi.fn(actual.readPidNamespaceId),
    readProcStartToken: vi.fn(actual.readProcStartToken),
  };
});

describe.skipIf(process.platform !== 'linux')(
  'PeerEndpoint on Linux without its identity',
  () => {
    const roots: string[] = [];

    // 【補足】mockReset でスパイの設定（null を返す等）を消し、作った一時ディレクトリを削除する。
    afterEach(() => {
      vi.mocked(identity.readPidNamespaceId).mockReset();
      vi.mocked(identity.readProcStartToken).mockReset();
      for (const root of roots.splice(0)) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it.each([
      ['PID namespace', () => vi.mocked(identity.readPidNamespaceId)],
      ['start token', () => vi.mocked(identity.readProcStartToken)],
    ] as const)(
      'refuses to publish a record without its %s',
      async (_label, reader) => {
        const root = makeTempRoot();
        roots.push(root);
        const home = path.join(root, 'home');
        const socketPath = path.join(root, 'inbox.sock');
        reader().mockReturnValue(null);

        await expect(
          PeerEndpoint.start({
            name: 'x',
            qwenHome: home,
            socketPath,
            closeOnExit: false,
            keepAlive: false,
          }),
        ).rejects.toMatchObject({ code: 'registry-unwritable' });
        expect(fs.existsSync(home)).toBe(false);
        expect(fs.existsSync(socketPath)).toBe(false);
      },
    );
  },
);
