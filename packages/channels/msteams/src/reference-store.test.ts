import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileTeamsReferenceStore } from './reference-store.js';
import type { TeamsTarget } from './types.js';

// 【補足】このファイルの役割: reference-store.ts の FileTeamsReferenceStore の単体テスト。
// このストアは Teams の会話参照（ConversationReference: 後からボットが能動的に返信するために
// 必要な serviceUrl や会話 ID の組）をキーごとに JSON ファイルへ保存する。TeamsChannel が
// 受信時に set() し、プロセス再起動後の能動的な送信（proactive message）時に get() する。
// 実ファイルシステム（OS の一時ディレクトリ）を使い、モックは使っていない。

describe('FileTeamsReferenceStore', () => {
  // 【補足】1 つのテストで次の性質をまとめて検証している:
  //   1. 未登録キーの get() は undefined を返す
  //   2. 別インスタンスを作り直しても値が読める（＝ディスクに永続化されている）
  //   3. キー '../../outside' のようなリモート由来の ID をそのままパスに使わない
  //      （SHA-256 ハッシュ 64 桁 + .json のファイル名になり、ディレクトリ外へ書き出す
  //      パストラバーサル（path traversal）攻撃を防ぐ）
  //   4. POSIX 環境ではファイル権限が 0o600（所有者のみ読み書き可）になっている
  //      （会話参照は他ユーザーに読まれるべきでないため。Windows はパーミッションモデルが違うので除外）
  // finally で一時ディレクトリを必ず削除し、テストのゴミを残さない。
  it('persists references across instances without using remote IDs as paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qwen-teams-references-'));
    try {
      const store = new FileTeamsReferenceStore(directory);
      expect(await store.get('missing')).toBeUndefined();
      const target: TeamsTarget = {
        chatId: 'chat',
        threadId: 'thread',
        reference: {
          channelId: 'msteams',
          conversation: { id: 'chat;messageid=thread' },
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
        },
      };
      await store.set('../../outside', target);
      expect(
        await new FileTeamsReferenceStore(directory).get('../../outside'),
      ).toEqual(target);
      const files = await readdir(directory);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);
      if (process.platform !== 'win32')
        expect((await stat(join(directory, files[0]))).mode & 0o777).toBe(
          0o600,
        );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
