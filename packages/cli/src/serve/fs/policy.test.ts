/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Ignore } from '@qwen-code/qwen-code-core';
import {
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  assertTrustedForIntent,
  detectBinary,
  enforceReadBytesSize,
  enforceReadSize,
  enforceWriteSize,
  shouldIgnore,
} from './policy.js';
import { canonicalizeWorkspace, resolveWithinWorkspace } from './paths.js';
import { isFsError } from './errors.js';

// 【補足】このファイルの役割: policy.ts の各ポリシー関数の単体テスト。policy.ts は `qwen serve` の
// ファイルシステム境界（workspace-file-system.ts）が、パス解決の後に適用する「規則」を集めたもの。
// - shouldIgnore: .gitignore / .qwenignore 形式の無視ルールに該当するか
// - assertTrustedForIntent: 信頼されていない（untrusted）ワークスペースでは書き込み系操作を禁止
// - enforceReadSize / enforceReadBytesSize / enforceWriteSize: 読み書きサイズの上限
// - detectBinary: バイナリファイルの判定（テキスト読み込み API でバイナリを返さないため）
// これらが緩むと、巨大ファイルでメモリを使い切る、信頼していないリポジトリに書き込まれる、
// といった問題につながる。

// 【補足】shouldIgnore のテスト。各テストで一時ディレクトリにワークスペースを作り、
// resolveWithinWorkspace で正規化したパス（ResolvedPath 型）を渡す。Ignore は core パッケージの
// .gitignore 形式マッチャー。
describe('shouldIgnore', () => {
  let scratch: string;
  let workspace: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-policy-${randomBytes(4).toString('hex')}-`),
    );
    const wsDir = path.join(scratch, 'ws');
    await fsp.mkdir(wsDir, { recursive: true });
    workspace = canonicalizeWorkspace(wsDir);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  // 【補足】ファイルに対するパターン一致では category: 'file' が返る。
  it('flags files matching .gitignore-style patterns', async () => {
    const ignore = new Ignore().add(['*.log', 'dist/']);
    const target = path.join(workspace, 'app.log');
    await fsp.writeFile(target, '');
    const resolved = await resolveWithinWorkspace('app.log', workspace, 'read');
    expect(shouldIgnore(resolved, workspace, ignore)).toEqual({
      ignored: true,
      category: 'file',
    });
  });

  // 【補足】'build/' のような末尾スラッシュ付きパターンはディレクトリにだけ一致する。
  // 第 4 引数でディレクトリだと伝えると category: 'directory' が返る。
  it('flags directory patterns', async () => {
    const ignore = new Ignore().add(['build/']);
    const dir = path.join(workspace, 'build');
    await fsp.mkdir(dir);
    const resolved = await resolveWithinWorkspace('build', workspace, 'list');
    expect(shouldIgnore(resolved, workspace, ignore, 'directory')).toEqual({
      ignored: true,
      category: 'directory',
    });
  });

  it('flags non-trailing-slash directory patterns like node_modules', async () => {
    const ignore = new Ignore().add(['node_modules']);
    const dir = path.join(workspace, 'node_modules');
    await fsp.mkdir(dir);
    const resolved = await resolveWithinWorkspace(
      'node_modules',
      workspace,
      'list',
    );
    // No-trailing-slash patterns get registered in both ignorers; either
    // shows up as an ignore hit. We accept whichever category fires.
    // 末尾スラッシュのないパターンは（ファイル用とディレクトリ用の）両方の判定器に登録されるため、
    // どちらで一致しても無視対象になる。ここではどちらの category で一致しても受け入れる。
    const verdict = shouldIgnore(resolved, workspace, ignore, 'directory');
    expect(verdict.ignored).toBe(true);
  });

  it('returns false when no rule matches', async () => {
    const ignore = new Ignore().add(['*.log']);
    const target = path.join(workspace, 'src.ts');
    await fsp.writeFile(target, '');
    const resolved = await resolveWithinWorkspace('src.ts', workspace, 'read');
    expect(shouldIgnore(resolved, workspace, ignore)).toEqual({
      ignored: false,
    });
  });

  // 【補足】'*' のような全一致パターンがあっても、ワークスペースのルート自体は無視しない。
  // ルートを無視すると一覧 API が何も返せなくなるため。
  it('never ignores the workspace root itself', async () => {
    const ignore = new Ignore().add(['*']);
    const resolved = await resolveWithinWorkspace('.', workspace, 'list');
    expect(shouldIgnore(resolved, workspace, ignore)).toEqual({
      ignored: false,
    });
  });
});

// 【補足】ワークスペースの信頼（trust）状態と操作の意図（intent）の組み合わせで、許可/拒否を検証する。
// 信頼済みなら何でも可、未信頼なら read/list/glob/stat の読み取り系のみ可で、
// write/edit/delete は untrusted_workspace（HTTP 403）になる。
describe('assertTrustedForIntent', () => {
  it('passes when trusted regardless of intent', () => {
    expect(() => assertTrustedForIntent(true, 'read')).not.toThrow();
    expect(() => assertTrustedForIntent(true, 'write')).not.toThrow();
    expect(() => assertTrustedForIntent(true, 'delete')).not.toThrow();
    expect(() => assertTrustedForIntent(true, 'list')).not.toThrow();
  });

  it('passes for read-style intents when untrusted', () => {
    expect(() => assertTrustedForIntent(false, 'read')).not.toThrow();
    expect(() => assertTrustedForIntent(false, 'list')).not.toThrow();
    expect(() => assertTrustedForIntent(false, 'glob')).not.toThrow();
    expect(() => assertTrustedForIntent(false, 'stat')).not.toThrow();
  });

  // 【補足】下の即時実行関数は「例外を捕まえて値として返す」ための書き方。投げられなければ
  // 'expected throw' で失敗させる。捕まえた例外の kind と status を個別に検証するために使う。
  it('throws untrusted_workspace for write intent when untrusted', () => {
    const err = (() => {
      try {
        assertTrustedForIntent(false, 'write');
      } catch (e) {
        return e;
      }
      throw new Error('expected throw');
    })();
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string; status: number }).kind).toBe(
      'untrusted_workspace',
    );
    expect((err as { kind: string; status: number }).status).toBe(403);
  });

  it('throws untrusted_workspace for edit intent when untrusted', () => {
    expect(() => assertTrustedForIntent(false, 'edit')).toThrowError(
      /edit operations are forbidden/,
    );
  });

  it('throws untrusted_workspace for delete intent when untrusted', () => {
    expect(() => assertTrustedForIntent(false, 'delete')).toThrowError(
      /delete operations are forbidden/,
    );
  });
});

// 【補足】テキスト読み込みのサイズ制御。上限を超えても例外にはせず、上限まで読んで
// truncated=true（切り詰めた）を返す設計であることを検証する。
describe('enforceReadSize', () => {
  it('returns full size when under the cap', () => {
    expect(enforceReadSize(1024)).toEqual({
      bytesToRead: 1024,
      truncated: false,
    });
  });

  it('returns the cap and truncated=true when over', () => {
    expect(enforceReadSize(MAX_READ_BYTES + 1)).toEqual({
      bytesToRead: MAX_READ_BYTES,
      truncated: true,
    });
  });

  // 【補足】第 2 引数で呼び出しごとの上限を指定できる（既定の MAX_READ_BYTES より優先）。
  it('honors a per-call max override', () => {
    expect(enforceReadSize(2048, 1024)).toEqual({
      bytesToRead: 1024,
      truncated: true,
    });
    expect(enforceReadSize(512, 1024)).toEqual({
      bytesToRead: 512,
      truncated: false,
    });
  });
});

// 【補足】書き込みは切り詰めると内容が壊れるので、上限超過は file_too_large（HTTP 413）で拒否する。
// 上限ちょうど（MAX_WRITE_BYTES）は許可される境界値も確認している。
describe('enforceWriteSize', () => {
  it('passes when under the write cap', () => {
    expect(() => enforceWriteSize(1024)).not.toThrow();
    expect(() => enforceWriteSize(MAX_WRITE_BYTES)).not.toThrow();
  });

  it('throws file_too_large when over the cap', () => {
    const err = (() => {
      try {
        enforceWriteSize(MAX_WRITE_BYTES + 1);
      } catch (e) {
        return e;
      }
      throw new Error('expected throw');
    })();
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string; status: number }).kind).toBe(
      'file_too_large',
    );
    expect((err as { kind: string; status: number }).status).toBe(413);
  });
});

// 【補足】バイナリ読み込み（readBytes）は途中で切ると意味を成さないため、テキストと違い
// 上限超過は例外（file_too_large）にする。
describe('enforceReadBytesSize', () => {
  it('passes when under the cap', () => {
    expect(() => enforceReadBytesSize(1024)).not.toThrow();
  });

  it('throws file_too_large when over', () => {
    const err = (() => {
      try {
        enforceReadBytesSize(MAX_READ_BYTES + 1);
      } catch (e) {
        return e;
      }
      throw new Error('expected throw');
    })();
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });
});

// 【補足】detectBinary は実ファイルの先頭部分を読んでバイナリかどうかを判定する。
// NUL バイト（0x00）が含まれていればバイナリとみなす、という判定を検証する。
describe('detectBinary', () => {
  let scratch: string;
  let workspace: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-binary-${randomBytes(4).toString('hex')}-`),
    );
    const wsDir = path.join(scratch, 'ws');
    await fsp.mkdir(wsDir, { recursive: true });
    workspace = canonicalizeWorkspace(wsDir);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('reports text files as non-binary', async () => {
    const target = path.join(workspace, 'plain.txt');
    await fsp.writeFile(target, 'hello world\nsecond line\n');
    const resolved = await resolveWithinWorkspace(
      'plain.txt',
      workspace,
      'read',
    );
    expect(await detectBinary(resolved)).toBe(false);
  });

  it('reports buffers with null bytes as binary', async () => {
    const target = path.join(workspace, 'bin.dat');
    const buf = Buffer.alloc(64);
    buf[10] = 0; // null byte triggers binary detection （NUL バイトがあるとバイナリと判定される）
    await fsp.writeFile(target, buf);
    const resolved = await resolveWithinWorkspace('bin.dat', workspace, 'read');
    expect(await detectBinary(resolved)).toBe(true);
  });
});
