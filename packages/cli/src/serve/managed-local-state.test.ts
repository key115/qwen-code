/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: openManagedLocalState（managed-local-state.ts）の単体テスト。
// マネージドローカルサーブのデータディレクトリを開いて排他ロックを取り、永続状態 state.json
// （ポート番号・各種トークン/鍵）を初回生成または読み込む処理を検証する。
// state.json はデータベース等と一緒に保管されるべきもので、壊れたり消えたりした場合に勝手に作り直すと
// 既存データと鍵が食い違って復旧不能になるため、「作り直さずにエラーで止める」ことが重要な性質。
// ファイル権限（0o600/0o700）やシンボリックリンクの検査を含むため Windows では skip する。
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  chmod,
  symlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openManagedLocalState } from './managed-local-state.js';

describe.skipIf(process.platform === 'win32')(
  'Managed local persistent state',
  () => {
    let temporary: string;
    // 【補足】検証内容:
    // 1. ディレクトリは 0o700、state.json は 0o600 で作られる（他ユーザーから秘密を読まれない）
    // 2. 旧項目 brokerPort は持たず、javaPort と harnessPort は別々の値
    // 3. 6 種類のトークン/鍵がすべて異なる値で生成される
    // 4. 開いている間に同じディレクトリを開こうとすると 'already in use'（二重起動の防止）
    // 5. release 後に開き直すと、同じ状態（資格情報・ポート）が復元される
    beforeEach(async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-state-'));
    });
    afterEach(async () => {
      await rm(temporary, { recursive: true, force: true });
    });

    it('retains credentials, identity and ports on restart and excludes concurrent launchers', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      try {
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
        expect(
          (await stat(path.join(directory, 'state.json'))).mode & 0o777,
        ).toBe(0o600);
        expect(first.state).not.toHaveProperty('brokerPort');
        expect(
          new Set([first.state.javaPort, first.state.harnessPort]).size,
        ).toBe(2);
        expect(
          JSON.parse(
            await readFile(path.join(directory, 'state.json'), 'utf8'),
          ),
        ).toEqual(first.state);
        expect(
          new Set([
            first.state.publicToken,
            first.state.harnessToken,
            first.state.brokerToken,
            first.state.signingKey,
            first.state.writerBindingKey,
            first.state.runtimeCredentialKey,
          ]).size,
        ).toBe(6);
        await expect(openManagedLocalState(directory)).rejects.toThrow(
          'already in use',
        );
      } finally {
        await first.release();
      }
      const second = await openManagedLocalState(directory);
      // 【補足】検証内容: スキーマ 1 の古い state.json に残る brokerPort（旧項目）は受け入れるが、使わず（読み込み結果に含めず）、
      // ファイルも書き換えない（後方互換のため、ディスク上の内容はそのまま保つ）。
      try {
        expect(second.state).toEqual(first.state);
      } finally {
        await second.release();
      }
    });

    it('accepts schema 1 state with a legacy broker port without using or rewriting it', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      const statePath = path.join(directory, 'state.json');
      const current = JSON.parse(await readFile(statePath, 'utf8')) as Record<
        string,
        unknown
      >;
      const legacy = { ...current, brokerPort: current['javaPort'] };
      await writeFile(statePath, `${JSON.stringify(legacy, null, 2)}\n`, {
        mode: 0o600,
      });

      const reopened = await openManagedLocalState(directory);
      try {
        expect(reopened.state).toEqual(current);
        // 【補足】検証内容: state.json が壊れている場合は 'Invalid local state' で失敗し内容を変えない。
        // state.json が消えている（ディレクトリは既存）場合は 'restore the original'（元のファイルを復元せよ）で失敗し、新規作成もしない。
        expect(reopened.state).not.toHaveProperty('brokerPort');
      } finally {
        await reopened.release();
      }
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual(legacy);
    });

    it('does not replace corrupted or missing state alongside persisted data', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      const statePath = path.join(directory, 'state.json');
      const original = await readFile(statePath, 'utf8');
      await writeFile(statePath, '{"schemaVersion":1}', { mode: 0o600 });
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'Invalid local state',
      );
      expect(await readFile(statePath, 'utf8')).toBe('{"schemaVersion":1}');
      await writeFile(statePath, original, { mode: 0o600 });
      // 【補足】検証内容: state.json が他ユーザーにも読める権限（0o644）なら 'mode 0600' を要求して拒否し、
      // データディレクトリがシンボリックリンクなら拒否する（リンク先の差し替えによる攻撃を防ぐ）。
      await rm(statePath);
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'restore the original',
      );
      await expect(stat(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects public credential files and symbolic-link data directories', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      await chmod(path.join(directory, 'state.json'), 0o644);
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'mode 0600',
      );
      const link = path.join(temporary, 'link');
      await symlink(directory, link);
      await expect(openManagedLocalState(link)).rejects.toThrow(
        'symbolic link',
      );
    });
  },
);
