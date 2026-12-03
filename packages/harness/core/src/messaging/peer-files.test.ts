/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV_PRODUCT_HOME } from '../config/brand.js';
import {
  MAX_PEER_FILES,
  getInboundUploadDir,
  describePeerFiles,
  discardPeerFiles,
  injectPeerFilePrefix,
  isPeerFileRef,
  materializePeerFiles,
} from './peer-files.js';

// 【補足】このファイルの役割: peer-files.ts（セッション間メッセージのファイル添付）を検証する。
// 仕組み: 送信側はファイルの中身ではなく絶対パスを送り（同じマシン・同じファイルシステムなので）、
// 受信側はそれを自分のアップロード用ディレクトリにコピーし、本文の先頭に `@"コピー先パス"` を付けて
// 既存の @ファイル参照の仕組みでモデルに読ませる。検証対象の関数:
// - describePeerFiles(): 送信側で添付候補を検査（絶対パスか・通常ファイルか・読めるか・件数上限）
// - isPeerFileRef(): 受信したデータが正しい添付参照の形か判定する型ガード
// - materializePeerFiles(): 受信側でコピーを実行（パストラバーサル対策・同名衝突回避を含む）
// - injectPeerFilePrefix(): 本文に @参照と「届かなかった添付」の告知を付ける
// - discardPeerFiles(): 受け入れられなかった保留メッセージのコピー済みファイルを削除する
// 相手のピアは信頼できない前提なので、「受信側のディレクトリの外を読ませない/消させない」テストが多い。

// 【補足】テストごとに作る一時作業ディレクトリと、退避した環境変数（製品のホームディレクトリ）の元の値。
let workDir: string;
let previousHome: string | undefined;

// 【補足】作業ディレクトリにテスト用ファイルを作り、その絶対パスを返すヘルパー。
async function makeFile(name: string, contents = 'hello'): Promise<string> {
  const file = path.join(workDir, name);
  await fs.writeFile(file, contents);
  return file;
}

describe('peer files', () => {
  // 【補足】ENV_PRODUCT_HOME（~/.qwen に相当するディレクトリを差し替える環境変数）を一時ディレクトリに向け、
  // アップロード用ディレクトリが本物のホームに作られないようにする。afterEach で元に戻して片付ける。
  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-peer-files-'));
    previousHome = process.env[ENV_PRODUCT_HOME];
    process.env[ENV_PRODUCT_HOME] = path.join(workDir, 'home');
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env[ENV_PRODUCT_HOME];
    else process.env[ENV_PRODUCT_HOME] = previousHome;
    await fs.rm(workDir, { recursive: true, force: true });
  });

  // 【補足】送信側の検査。受け付けたファイルは files に（パス・名前・バイト数）、拒否したものは理由付きで rejected に入る。
  describe('describePeerFiles', () => {
    it('accepts a readable absolute path', async () => {
      const file = await makeFile('a.txt');
      const result = await describePeerFiles([file]);
      expect(result.files).toEqual([
        { path: file, name: 'a.txt', bytes: 5 },
      ]);
      expect(result.rejected).toHaveLength(0);
    });

    it('rejects a relative path', async () => {
      const result = await describePeerFiles(['relative.txt']);
      expect(result.files).toHaveLength(0);
      expect(result.rejected[0]).toContain('not an absolute path');
    });

    it('rejects a directory', async () => {
      const result = await describePeerFiles([workDir]);
      expect(result.rejected[0]).toContain('not a regular file');
    });

    it('rejects a missing file', async () => {
      const result = await describePeerFiles([path.join(workDir, 'nope.txt')]);
      expect(result.rejected[0]).toContain('unreadable');
    });

    // 【補足】MAX_PEER_FILES を超えた分は黙って捨てず、「上限を超えた」と rejected の末尾で知らせる。
    it('caps the number of attachments and says so', async () => {
      const files = await Promise.all(
        Array.from({ length: MAX_PEER_FILES + 2 }, (_, i) =>
          makeFile(`f${i}.txt`),
        ),
      );
      const result = await describePeerFiles(files);
      expect(result.files).toHaveLength(MAX_PEER_FILES);
      expect(result.rejected.at(-1)).toContain('beyond the limit');
    });
  });

  // 【補足】isPeerFileRef() は受信した unknown な値が { path, name, bytes } の正しい形かを調べる型ガード（type guard）。
  // TypeScript では戻り値型 `value is PeerFileRef` により、true の分岐で型が絞り込まれる（Java の instanceof に近い役割）。
  describe('isPeerFileRef', () => {
    it('accepts a well-formed reference', () => {
      expect(isPeerFileRef({ path: '/a', name: 'a', bytes: 1 })).toBe(true);
    });

    it('rejects malformed values', () => {
      expect(isPeerFileRef(null)).toBe(false);
      expect(isPeerFileRef({ path: '/a' })).toBe(false);
      expect(isPeerFileRef({ path: '', name: 'a', bytes: 1 })).toBe(false);
    });
  });

  // 【補足】受信側のコピー処理。第 2 引数のセッション ID ごとにアップロード用ディレクトリ（getInboundUploadDir）が決まる。
  describe('materializePeerFiles', () => {
    it('copies into the receiver uploads directory', async () => {
      const source = await makeFile('report.txt', 'payload');
      const result = await materializePeerFiles(
        [{ path: source, name: 'report.txt', bytes: 7 }],
        'session-abc',
      );

      expect(result.received).toBe(1);
      const copied = result.paths[0];
      expect(copied.startsWith(getInboundUploadDir('session-abc'))).toBe(true);
      await expect(fs.readFile(copied, 'utf8')).resolves.toBe('payload');
    });

    // 【補足】移動ではなくコピーなので、送信側の元ファイルは残る。
    it('leaves the sender original in place', async () => {
      const source = await makeFile('keep.txt');
      await materializePeerFiles(
        [{ path: source, name: 'keep.txt', bytes: 5 }],
        'session-abc',
      );
      await expect(fs.stat(source)).resolves.toBeDefined();
    });

    // 【補足】名前に '../../' を含めてアップロード用ディレクトリの外に書かせる攻撃（パストラバーサル）を無害化し、
    // コピー先が必ずディレクトリ内に収まることを確認する。
    it('sanitizes a traversal-style name', async () => {
      const source = await makeFile('safe.txt');
      const result = await materializePeerFiles(
        [{ path: source, name: '../../escape.txt', bytes: 5 }],
        'session-abc',
      );
      const copied = result.paths[0];
      expect(copied.startsWith(getInboundUploadDir('session-abc'))).toBe(true);
      expect(copied).not.toContain('..');
    });

    // 【補足】存在しない・読めない添付は例外で全体を失敗させず、rejected に名前を記録して続行する。
    it('records an unreadable attachment as rejected', async () => {
      const result = await materializePeerFiles(
        [{ path: path.join(workDir, 'ghost.txt'), name: 'ghost.txt', bytes: 1 }],
        'session-abc',
      );
      expect(result.received).toBe(0);
      expect(result.rejected).toEqual(['ghost.txt']);
    });

    // 【補足】参照の形をしていない値（null や数値）は無視する。受信データは外部入力なので何が来ても落ちないこと。
    it('ignores entries that are not references', async () => {
      const result = await materializePeerFiles([null, 42], 'session-abc');
      expect(result.received).toBe(0);
    });

    // [RA4] The sender rejects a relative path, but a peer is free not to be
    // our sender. Unchecked, `fs.stat`/`fs.copyFile` resolved it against the
    // *receiver's* cwd, so a crafted frame reached a path the sender could not
    // even name.
    //
    // 日本語
    // [RA4] 送信側（describePeerFiles）は相対パスを拒否するが、ピアが我々の送信側実装を使っているとは限らない。
    // 検査しなければ `fs.stat` / `fs.copyFile` は相対パスを *受信側の* カレントディレクトリ基準で解決してしまい、
    // 細工したフレームによって、送信側が名指しすらできないパスに到達できてしまっていた。
    // 【補足】相対パス・'../' を含むパス・NUL 文字入りのパスの 3 種がすべて拒否されることを確認する。
    it('[RA4] rejects a reference that is not an absolute path', async () => {
      await makeFile('secret.txt', 'private');
      const result = await materializePeerFiles(
        [
          { path: 'secret.txt', name: 'secret.txt', bytes: 7 },
          { path: '../../etc/hosts', name: 'hosts', bytes: 1 },
          { path: `${workDir}/nul${String.fromCharCode(0)}.txt`, name: 'nul.txt', bytes: 1 },
        ],
        'session-abc',
      );
      expect(result.received).toBe(0);
      expect(result.rejected).toEqual(['secret.txt', 'hosts', 'nul.txt']);
    });

    // [RA4] Rejected names are read by a human in the message body, so they are
    // display-sanitized rather than filename-sanitized: the latter replaces
    // every non-ASCII character and would report `报告.pdf` as `___.pdf`.
    //
    // 日本語
    // [RA4] 拒否されたファイル名はメッセージ本文の中で人間が読むので、ファイル名用ではなく表示用の無害化をかける。
    // ファイル名用の無害化は非 ASCII 文字をすべて置き換えるため、`报告.pdf` が `___.pdf` と報告されてしまう。
    // 【補足】一方で ESC（エスケープ文字）のような危険な制御文字は表示用の無害化で取り除かれる。
    it('[RA4] keeps a non-ASCII name legible when reporting it as rejected', async () => {
      const result = await materializePeerFiles(
        [
          { path: path.join(workDir, 'gone.txt'), name: '报告 final.pdf', bytes: 1 },
          {
            path: path.join(workDir, 'gone2.txt'),
            // Spelled out rather than embedded: an invisible control byte in a
            // source file is unreadable in a diff.
            // ソースに直接埋め込まず String.fromCharCode(27) で書いている。目に見えない制御バイトは diff で読めないため。
            name: `esc${String.fromCharCode(27)}[2Jape`,
            bytes: 1,
          },
        ],
        'session-abc',
      );
      expect(result.rejected).toEqual(['报告 final.pdf', 'esc[2Jape']);
    });

    // [RA5] Two messages are copied serially but can land in the same
    // millisecond, and the per-message index restarts at 0. Keyed on those
    // alone, the second copy took the first's path — so the first message's
    // recorded attachment silently pointed at the second message's bytes.
    //
    // 日本語
    // [RA5] 2 つのメッセージは順にコピーされるが、同じミリ秒内に処理されることがあり、メッセージ内の添付番号は 0 から振り直される。
    // （時刻・番号）だけでコピー先名を決めていたため、2 通目のコピーが 1 通目と同じパスを使ってしまい、
    // 1 通目に記録された添付が、黙って 2 通目の中身を指すようになっていた。
    // 【補足】Promise.all で 2 つのコピーを同時に走らせ、コピー先が別々で中身も正しいことを確認する回帰テスト。
    it('[RA5] does not let one message overwrite another message attachment', async () => {
      // Same `name`, different sources: the destination basename comes from
      // the name, which is what collided.
      // 同じ `name` で中身の異なるファイルを使う。コピー先のファイル名は name から作られ、そこが衝突していた。
      const first = await makeFile('first-source.md', 'first');
      const second = await makeFile('second-source.md', 'second');

      const [one, two] = await Promise.all([
        materializePeerFiles([{ path: first, name: 'notes.md', bytes: 5 }], 'session-abc'),
        materializePeerFiles([{ path: second, name: 'notes.md', bytes: 6 }], 'session-abc'),
      ]);

      expect(one.paths[0]).not.toBe(two.paths[0]);
      await expect(fs.readFile(one.paths[0], 'utf8')).resolves.toBe('first');
      await expect(fs.readFile(two.paths[0], 'utf8')).resolves.toBe('second');
    });
  });

  // 【補足】コピー結果を本文に反映する。コピーできたファイルは `@"パス"` として先頭に付け（モデルが既存の @参照処理で読む）、
  // 届かなかった添付は隠さずに名前を本文で知らせる。何も無ければ本文は変えない。
  describe('injectPeerFilePrefix', () => {
    it('prefixes mention refs', () => {
      const text = injectPeerFilePrefix('look at this', {
        received: 1,
        paths: ['/uploads/a.txt'],
        rejected: [],
      });
      expect(text).toBe('@"/uploads/a.txt" look at this');
    });

    it('names rejected attachments instead of hiding them', () => {
      const text = injectPeerFilePrefix('look', {
        received: 0,
        paths: [],
        rejected: ['big.bin'],
      });
      expect(text).toContain('Attachments not delivered: big.bin');
    });

    it('leaves the text alone when there is nothing to say', () => {
      expect(
        injectPeerFilePrefix('plain', { received: 0, paths: [], rejected: [] }),
      ).toBe('plain');
    });
  });
  describe('discardPeerFiles', () => {
    // [AC16] A held message's files are written on arrival, so a message that
    // is never accepted has to clean up after itself.
    // [AC16] 保留されたメッセージのファイルは到着時点で書き込まれる。だから最後まで受け入れられなかったメッセージは、自分で後始末をしなければならない。
    it('removes files it copied into the uploads directory', async () => {
      const source = await makeFile('doc.txt');
      const materialized = await materializePeerFiles(
        [{ path: source, name: 'doc.txt', bytes: 5 }],
        'session-1',
      );
      const [copied] = materialized.paths;
      await expect(fs.stat(copied)).resolves.toBeDefined();

      expect(await discardPeerFiles(materialized.paths, 'session-1')).toBe(1);
      await expect(fs.stat(copied)).rejects.toThrow();
    });

    // [AC16] Confined to the uploads directory, so a forged entry cannot turn a
    // denial into an arbitrary unlink.
    // [AC16] 削除はアップロード用ディレクトリ内に限定される。そのため偽造したエントリによって、拒否操作を任意ファイルの削除（unlink）に変えることはできない。
    it('ignores a path outside the uploads directory', async () => {
      const outside = await makeFile('precious.txt');
      expect(await discardPeerFiles([outside], 'session-1')).toBe(0);
      await expect(fs.stat(outside)).resolves.toBeDefined();
    });

    // 【補足】一見ディレクトリ内に見えるが '..' で外に抜けるパスも、正規化して判定するので削除しない。
    it('ignores a traversal that escapes the uploads directory', async () => {
      const outside = await makeFile('escape.txt');
      const traversal = path.join(
        getInboundUploadDir('session-1'),
        '..',
        '..',
        '..',
        path.relative('/', outside),
      );
      expect(await discardPeerFiles([traversal], 'session-1')).toBe(0);
      await expect(fs.stat(outside)).resolves.toBeDefined();
    });

    // Best-effort: a leftover file in our own uploads directory is untidy, not
    // unsafe, and is not worth failing a denial over.
    // ベストエフォート（できる範囲で行う）。自分のアップロード用ディレクトリに残ったファイルは散らかっているだけで危険ではなく、
    // そのために拒否操作を失敗させる価値はない。
    it('survives a file that is already gone', async () => {
      const missing = path.join(getInboundUploadDir('session-1'), 'ghost.txt');
      await expect(discardPeerFiles([missing], 'session-1')).resolves.toBe(0);
    });

    it('does nothing for an empty list', async () => {
      expect(await discardPeerFiles([], 'session-1')).toBe(0);
    });
  });
});
