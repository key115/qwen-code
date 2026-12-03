/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import {
  extractSlashCommandToken,
  extractCommandStyleToken,
  extractPotentialCommandStyleToken,
} from './slashCommandToken.js';

// 【補足】このファイルの役割: slashCommandToken.ts の単体テスト。ユーザー入力が `/model` や `?help` のような
// コマンドかを判定し、コマンド名を取り出す関数を検証する（呼び出し元: ui/hooks/slashCommandProcessor.ts、
// nonInteractiveCliCommands.ts など）。`/etc/hosts を見て` のようなパスで始まる普通の質問を、
// コマンドと誤認しないことが重要な観点。
// 【補足】「/tmp のように実在する絶対パスならコマンドではない」という判定に fs.existsSync を使うため、
// node:fs をモックして存在判定をテストから制御する（既定は「存在しない」）。
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => false),
}));

const mockedExistsSync = vi.mocked(existsSync);

describe('slashCommandToken', () => {
  beforeEach(() => {
    mockedExistsSync.mockReset();
    mockedExistsSync.mockReturnValue(false);
  });

  // 【補足】`/` で始まる入力だけを対象にする版。
  describe('extractSlashCommandToken', () => {
    it('returns the command name for a plain slash command', () => {
      expect(extractSlashCommandToken('/model')).toBe('model');
      expect(extractSlashCommandToken('  /model sonnet  ')).toBe('model');
    });

    it('accepts the full command-name character set', () => {
      expect(extractSlashCommandToken('/server:prompt')).toBe('server:prompt');
      expect(extractSlashCommandToken('/my_command-2')).toBe('my_command-2');
    });

    // 【補足】`/` を 2 つ以上含むもの（入れ子のパス）はコマンドではない。
    it('returns null for nested paths', () => {
      expect(extractSlashCommandToken('/etc/hosts')).toBeNull();
      expect(extractSlashCommandToken('/home/user/x.txt')).toBeNull();
    });

    // 【補足】`/tmp` は形式上コマンド名として正しいが、実在するパスなのでコマンド扱いしない。
    it('returns null when the token names an existing absolute path', () => {
      mockedExistsSync.mockReturnValue(true);
      expect(extractSlashCommandToken('/tmp')).toBeNull();
      expect(mockedExistsSync).toHaveBeenCalledWith('/tmp');
    });

    // 【補足】許可文字（英数字・`:`・`_`・`-`）以外を含む名前は null。空白以降は引数とみなし、先頭の語だけを返す。
    it('returns null for unsupported character sets', () => {
      expect(extractSlashCommandToken('/über')).toBeNull();
      expect(extractSlashCommandToken('/hello world')).toBe('hello');
      expect(extractSlashCommandToken('/')).toBeNull();
    });

    it('returns null for input that is not slash-prefixed', () => {
      expect(extractSlashCommandToken('model')).toBeNull();
      expect(extractSlashCommandToken('?help')).toBeNull();
    });
  });

  // 【補足】`/` に加えて `?`（ヘルプ形式）の接頭辞も受け付ける版。拒否ルールは `/` 版と同じ。
  describe('extractCommandStyleToken', () => {
    it('accepts both the slash and question-mark prefixes', () => {
      expect(extractCommandStyleToken('/help')).toBe('help');
      expect(extractCommandStyleToken('?help')).toBe('help');
      expect(extractCommandStyleToken('  ?help me  ')).toBe('help');
    });

    it('applies the same rejections as the slash-only variant', () => {
      expect(extractCommandStyleToken('/etc/hosts')).toBeNull();
      expect(extractCommandStyleToken('?über')).toBeNull();
      expect(extractCommandStyleToken('help')).toBeNull();
    });
  });

  // 【補足】「コマンドかもしれない」候補を緩めに取り出す版。最終判断は登録済みコマンド一覧（カタログ）との照合に任せる。
  describe('extractPotentialCommandStyleToken', () => {
    // 【補足】`/tmp` や中国語名のコマンドは、ここでは捨てずに候補として残す（ユーザー定義コマンドに非 ASCII 名があり得るため）。
    it('keeps ambiguous root paths and non-ASCII names until catalog resolution', () => {
      expect(extractPotentialCommandStyleToken('/tmp')).toBe('tmp');
      expect(extractPotentialCommandStyleToken('/中文命令')).toBe('中文命令');
    });

    // 【補足】明らかなパス（/Users/...）やソースコードのコメント（// や /* */）を貼り付けた入力は候補にしない。
    it('rejects unambiguous paths and source-code comments', () => {
      expect(extractPotentialCommandStyleToken('/Users/me/project')).toBeNull();
      expect(extractPotentialCommandStyleToken('// comment')).toBeNull();
      expect(extractPotentialCommandStyleToken('/* comment */')).toBeNull();
    });
  });
});
