/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 終了済み（terminal）レコードの最終状態を、
// 「識別子ごとに 1 ファイル・書き込みは 1 回限り」で固定するファイルストア。
// - managed-activation-store.ts（kind='activation'）と managed-session-inbox.ts（kind='inbox'）が
//   `<journalPath>.terminal-identities/` ディレクトリを作って利用する。
// - ジャーナル（追記型ログ）から導出した最終状態を、後から別の内容で上書きされないよう
//   ハードリンクによる原子的な公開（atomic publish）で保存し、以後の読み出しで内容の一致を検証する。
// - ここで言う "terminal" は「端末」ではなく「終端状態（もう変化しない状態）」の意味。
import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  open,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { openNoFollow } from '../utils/no-follow-open.js';
import { syncManagedJournalDirectory } from './managed-journal-snapshot.js';

/** A derived index; callers must supply the journal's validated terminal. （派生インデックス。呼び出し側はジャーナルで検証済みの終端状態を渡す必要がある） */
// 【補足】ジェネリクス <T extends object> は Java の <T extends Object> と同様に、
// 保存する終端状態の型を呼び出し側（スナップショット型）で決められるようにしている。
export class FileManagedTerminalIdentityStore<T extends object> {
  private readonly directory: string;

  constructor(
    journalPath: string,
    private readonly kind: 'activation' | 'inbox',
  ) {
    this.directory = `${journalPath}.terminal-identities`;
  }

  // 【補足】名前は read だが「無ければ書き込み、有れば一致を検証して読む」操作（get-or-create）。
  // identity は [tenantId, sessionId, activationId/messageId] のような 3 要素タプル。
  // 手順:
  //  1. 期待するファイル内容（バージョン・種別・識別子・状態・状態の SHA-256）を組み立てる。
  //  2. ファイル名は identity の SHA-256（パスに使えない文字や長さの問題を避ける）。
  //  3. 既存ファイルがあればバイト単位で完全一致を確認（不一致ならエラー = ジャーナルとの矛盾）。
  //  4. 無ければ一時ファイル `.pending-<uuid>` に書いて fsync し、link() で本名へ原子的に公開する。
  //     link() は既存ファイルを上書きしないため、並行書き込みでも最初の 1 つだけが勝つ（EEXIST は許容）。
  //  5. 公開後に再読込して一致を確認し、ディレクトリも fsync して永続化を保証する。
  async read(
    identity: readonly [string, string, string],
    terminal: T,
  ): Promise<T> {
    const state = JSON.stringify(terminal);
    const bytes = Buffer.from(
      `${JSON.stringify({
        v: 1,
        kind: this.kind,
        identity,
        terminal,
        digest: createHash('sha256').update(state).digest('hex'),
      })}\n`,
    );
    const name = createHash('sha256')
      .update(JSON.stringify(identity))
      .digest('hex');
    const target = path.join(this.directory, `${name}.json`);

    await this.ensureDirectory();
    let stored = await this.readExisting(target, bytes);
    if (stored === undefined) {
      const pending = path.join(this.directory, `.pending-${randomUUID()}`);
      try {
        const handle = await open(pending, 'wx', 0o600);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await link(pending, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        stored = await this.readExisting(target, bytes);
        if (stored === undefined) {
          throw new Error('Terminal identity publication is missing.');
        }
      } finally {
        await unlink(pending).catch(() => undefined);
      }
    }
    await syncManagedJournalDirectory(target);
    return (JSON.parse(stored.toString('utf8')) as { terminal: T }).terminal;
  }

  // 【補足】親ディレクトリと格納ディレクトリが実ディレクトリ（シンボリックリンクではない）ことを確認する。
  // シンボリックリンク経由で別の場所に書かせる攻撃や事故を防ぐため。mode 0o700 で所有者のみアクセス可。
  private async ensureDirectory(): Promise<void> {
    await this.assertDirectory(path.dirname(this.directory));
    try {
      await mkdir(this.directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await this.assertDirectory(this.directory);
    await syncManagedJournalDirectory(this.directory);
  }

  private async assertDirectory(directory: string): Promise<void> {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Terminal identity index requires a real directory.');
    }
  }

  // 【補足】既存レコードを読み、期待バイト列と完全一致するか検証する。ファイルが無ければ undefined。
  // openNoFollow でシンボリックリンクを辿らずに開き、サイズ確認 → 全バイト読み込み → 再度サイズ確認
  // （読み込み中に追記・切り詰めされていないか）→ 内容比較、の順で検証する。
  private async readExisting(
    target: string,
    expected: Buffer,
  ): Promise<Buffer | undefined> {
    let handle: FileHandle;
    try {
      handle = await openNoFollow(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== expected.byteLength) {
        throw new Error('Terminal identity record size is invalid.');
      }
      const bytes = Buffer.alloc(expected.byteLength);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.byteLength - offset,
          offset,
        );
        if (bytesRead === 0) {
          throw new Error('Terminal identity record is truncated.');
        }
        offset += bytesRead;
      }
      if (
        (await handle.stat()).size !== expected.byteLength ||
        !bytes.equals(expected)
      ) {
        throw new Error('Terminal identity record conflicts with its journal.');
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }
}
