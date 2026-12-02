// 【補足】このファイルの役割: Teams の返信先（TeamsTarget）をファイルに保存する既定の TeamsReferenceStore 実装。
// TeamsChannel.ts のコンストラクタで、options.referenceStore が無いときに
// `~/.qwen/channels/<チャネル名の SHA-256>/teams-references/` 配下を保存先として生成される。
// 受信時（TeamsChannel.accept()/dispatchPersisted()）に保存し、イベント文脈の外からの送信
// （TeamsChannel.sendThreadMessage()）で読み出して返信先を復元する。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TeamsReferenceStore, TeamsTarget } from './types.js';

/**
 * Atomic files for one process; shared hosts must supply their own durable store.
 *
 * 日本語
 * 単一プロセス向けのアトミックなファイル保存。複数プロセスで共有するホストは独自の永続ストアを用意すること。
 * 【補足】`constructor(private readonly directory: string)` は TypeScript のパラメータプロパティ構文で、
 * 引数宣言と同時に同名の private readonly フィールドを定義・代入する（Java ならフィールド宣言 + this.directory = directory）。
 */
export class FileTeamsReferenceStore implements TeamsReferenceStore {
  constructor(private readonly directory: string) {}

  // 【補足】キー（chatId と threadId の JSON 文字列）を SHA-256 でハッシュ化してファイル名にする。
  // 任意文字を含むキーをそのままファイル名にすると、パス区切りや `..` によるディレクトリ外への書き込み
  // （パストラバーサル）や長さ制限の問題が起きるため。
  private path(key: string): string {
    return join(
      this.directory,
      `${createHash('sha256').update(key).digest('hex')}.json`,
    );
  }

  // 【補足】ファイルが無い（ENOENT）場合だけ「未登録」として undefined を返し、それ以外のエラーは再送出する。
  async get(key: string): Promise<TeamsTarget | undefined> {
    try {
      return JSON.parse(await readFile(this.path(key), 'utf8')) as TeamsTarget;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return undefined;
      throw error;
    }
  }

  // 【補足】アトミックな書き込み手順:
  //   1. ディレクトリを所有者のみアクセス可（0o700）で作成
  //   2. 一意な一時ファイルに所有者のみ読み書き可（0o600）で書く（flag 'wx' = 既存なら失敗する排他作成）
  //   3. rename で本来のパスに置き換える（同一ファイルシステム上の rename はアトミックなので、
  //      読み手が書きかけの JSON を見ることがない）
  //   4. finally で一時ファイルを削除（rename 成功後は既に無いので force: true でエラーにしない）
  async set(key: string, target: TeamsTarget): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = this.path(key);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(target), {
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
