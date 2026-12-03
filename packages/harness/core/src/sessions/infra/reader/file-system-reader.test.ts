/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileSystemSessionReader（file-system-reader.ts）の結合テスト。
// このクラスはディスク上の transcript ファイル（<sessionId>.jsonl）を扱う読み取り側の窓口で、
// 1 プロジェクト内のファイル一覧、メタデータの読み出し、削除、そして設定ルート配下の
// projects/<バケット>/ を横断する全セッション一覧（listAllSessionFiles）を提供する。
// StandardSessionManager の list / listAll / delete から使われる。
// 一時ディレクトリに実ファイルを作って検証する（後片付けはしておらず OS の一時領域任せ）。
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileSystemSessionReader } from './file-system-reader.js';

async function makeTempDir(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'test-sessions-test-'));
}

describe('FileSystemSessionReader', () => {
  // 【補足】一覧は更新日時（mtime）の新しい順に並ぶ。2 つのファイルの mtime が同じにならないよう
  // setTimeout で 20ms 待ってから 2 つ目を書いている（Promise で包んで await できるようにした sleep）。
  it('lists session files sorted by mtime descending', async () => {
    const dir = await makeTempDir();
    const repo = new FileSystemSessionReader();

    const fileA = path.join(dir, 'a.jsonl');
    const fileB = path.join(dir, 'b.jsonl');
    await fs.writeFile(fileA, '{}');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.writeFile(fileB, '{}');

    const files = await repo.listSessionFiles(dir);

    expect(files).toEqual([fileB, fileA]);
  });

  // 【補足】ファイル名からセッション ID、先頭エントリの timestamp から開始日時、cwd・gitBranch を取り出すこと。
  it('reads session metadata from a transcript file', async () => {
    const dir = await makeTempDir();
    const repo = new FileSystemSessionReader();
    const filePath = path.join(dir, 's1.jsonl');

    await fs.writeFile(
      filePath,
      '{"type":"user","uuid":"u1","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/work","gitBranch":"main","message":{}}\n',
    );

    const meta = await repo.readSessionMetadata(filePath);

    expect(meta.sessionId).toBe('s1');
    expect(meta.sessionPath).toBe(filePath);
    expect(meta.startedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(meta.cwd).toBe('/work');
    expect(meta.gitBranch).toBe('main');
  });

  // 【補足】削除に成功すれば true、既に無ければ false を返す（例外にはしない）。
  it('deletes a session file and reports absence', async () => {
    const dir = await makeTempDir();
    const repo = new FileSystemSessionReader();
    const filePath = path.join(dir, 's1.jsonl');

    await fs.writeFile(filePath, '{}');
    expect(await repo.deleteSessionFile(filePath)).toBe(true);
    expect(await repo.deleteSessionFile(filePath)).toBe(false);
  });

  // 【補足】listAllSessionFiles(configHome, filter?) は configHome/projects 配下の各バケットを走査する。
  // filter は「バケット単位（sessionId なし）」と「ファイル単位（sessionId あり）」の 2 段階で呼ばれる。
  describe('listAllSessionFiles', () => {
    // 【補足】バケット B をバケット段階で、a1 をファイル段階で除外し、a2 だけが残ること。
    // 除外したバケット B の中身（b1）について filter が呼ばれない＝中を読みに行かないことも確認する。
    it('filters out buckets and session files', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      const bucketB = path.join(configHome, 'projects', 'bucket-b');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.mkdir(bucketB, { recursive: true });
      await fs.writeFile(path.join(bucketA, 'a1.jsonl'), '{}');
      await fs.writeFile(path.join(bucketA, 'a2.jsonl'), '{}');
      await fs.writeFile(path.join(bucketB, 'b1.jsonl'), '{}');

      const calls: Array<{ sessionId?: string; entryPath: string }> = [];
      const files = await repo.listAllSessionFiles(configHome, (options) => {
        calls.push(options);
        if (options.sessionId === undefined) {
          return options.entryPath !== bucketB;
        }
        return path.basename(options.entryPath, '.jsonl') !== 'a1';
      });

      expect(files.map((file) => path.basename(file)).sort()).toEqual([
        'a2.jsonl',
      ]);
      expect(calls).toContainEqual({ entryPath: bucketA });
      expect(calls).toContainEqual({ entryPath: bucketB });
      expect(calls).toContainEqual({
        sessionId: 'a2',
        entryPath: path.join(bucketA, 'a2.jsonl'),
      });
      expect(calls).toContainEqual({
        sessionId: 'a1',
        entryPath: path.join(bucketA, 'a1.jsonl'),
      });
      expect(calls).not.toContainEqual({
        sessionId: 'b1',
        entryPath: path.join(bucketB, 'b1.jsonl'),
      });
    });

    // 【補足】filter を渡さなければ、すべてのバケットのすべての .jsonl を返す。
    it('returns all files when no filter is supplied', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.writeFile(path.join(bucketA, 'a1.jsonl'), '{}');

      const files = await repo.listAllSessionFiles(configHome);

      expect(files.map((file) => path.basename(file))).toEqual(['a1.jsonl']);
    });

    // 【補足】バケット段階で全部拒否すれば空配列。
    it('returns empty array when filter rejects every bucket', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.writeFile(path.join(bucketA, 'a1.jsonl'), '{}');

      const files = await repo.listAllSessionFiles(configHome, () => false);

      expect(files).toEqual([]);
    });

    // 【補足】ファイル段階で全部拒否すれば空配列。バケット段階の呼び出しはバケット A の 1 回だけであること。
    it('returns empty array when filter rejects every file', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.writeFile(path.join(bucketA, 'a1.jsonl'), '{}');
      await fs.writeFile(path.join(bucketA, 'a2.jsonl'), '{}');

      const bucketCalls: string[] = [];
      const files = await repo.listAllSessionFiles(configHome, (options) => {
        if (options.sessionId === undefined) {
          bucketCalls.push(options.entryPath);
          return true;
        }
        return false;
      });

      expect(files).toEqual([]);
      expect(bucketCalls).toEqual([bucketA]);
    });

    // 【補足】sessionId だけを見るフィルタでも、バケット段階（sessionId が undefined）は true になるため
    // 全バケットが走査され、a1 だけが除外される。
    it('filters by sessionId while visiting all buckets', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      const bucketB = path.join(configHome, 'projects', 'bucket-b');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.mkdir(bucketB, { recursive: true });
      await fs.writeFile(path.join(bucketA, 'a1.jsonl'), '{}');
      await fs.writeFile(path.join(bucketB, 'b1.jsonl'), '{}');

      const files = await repo.listAllSessionFiles(
        configHome,
        ({ sessionId }) => sessionId !== 'a1',
      );

      expect(files.map((file) => path.basename(file))).toEqual(['b1.jsonl']);
    });

    // 【補足】projects 直下に紛れ込んだ通常ファイル（not-a-dir）は、filter には渡される（バケット候補として
    // 呼ばれる）が、ディレクトリではないので中身の列挙はされず結果にも含まれない。
    it('ignores non-directory entries in the projects directory', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      const strayFile = path.join(configHome, 'projects', 'not-a-dir');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.writeFile(path.join(bucketA, 'a1.jsonl'), '{}');
      await fs.writeFile(strayFile, '{}');

      const calls: string[] = [];
      const files = await repo.listAllSessionFiles(configHome, (options) => {
        if (options.sessionId === undefined) {
          calls.push(options.entryPath);
        }
        return true;
      });

      expect(files.map((file) => path.basename(file))).toEqual(['a1.jsonl']);
      expect(calls).toContainEqual(bucketA);
      expect(calls).toContainEqual(strayFile);
    });

    // 【補足】filter が全部許可しても、安全でないファイル名（パストラバーサルになりうる名前）は一覧に含めないことを意図したテスト。
    // 【注意: 実装との差異】path.join(bucketA, '../etc-passwd.jsonl') は正規化されて projects/etc-passwd.jsonl
    // （バケットの外、projects 直下の通常ファイル）になるため、実際には「ディレクトリでないので無視される」
    // 経路で除外されており、isSafeSessionFileStem() によるファイル名チェックは直接は通っていない。
    it('still guards unsafe file stems regardless of filter', async () => {
      const configHome = await makeTempDir();
      const repo = new FileSystemSessionReader();
      const bucketA = path.join(configHome, 'projects', 'bucket-a');
      await fs.mkdir(bucketA, { recursive: true });
      await fs.writeFile(path.join(bucketA, '../etc-passwd.jsonl'), '{}');
      await fs.writeFile(path.join(bucketA, 'safe.jsonl'), '{}');

      const files = await repo.listAllSessionFiles(configHome, () => true);

      expect(files.map((file) => path.basename(file))).toEqual(['safe.jsonl']);
    });
  });
});
