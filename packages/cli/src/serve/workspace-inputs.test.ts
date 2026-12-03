/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-inputs.ts（`qwen serve` の `--workspace` 引数を検証・正規化し、
// 登録可能なワークスペース数の上限を解決する処理）の単体テスト。
// - resolveSingleWorkspaceInput: 単一ワークスペース前提の呼び出し元向け。複数指定は拒否する。
// - resolveWorkspaceInputs: 複数ワークスペースを許すが、重複と入れ子（片方がもう片方の配下）は拒否する。
// - resolveMaxRegisteredWorkspaces: オプション → 環境変数 QWEN_SERVE_MAX_WORKSPACES → 既定値 256 の
//   順で上限を決め、1〜256 の整数以外は起動エラーにする。
// - 本体の呼び出し元: packages/cli/src/serve/run-qwen-serve.ts、server.ts など。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DuplicateWorkspaceInputError,
  MissingWorkspaceInputError,
  MultipleWorkspaceInputError,
  NestedWorkspaceInputError,
  MAX_REGISTERED_WORKSPACES,
  resolveMaxRegisteredWorkspaces,
  resolveSingleWorkspaceInput,
  resolveWorkspaceInputs,
} from './workspace-inputs.js';

// 【補足】旧来のチャネル制御側の上限（MAX_DAEMON_WORKSPACES）をわざと 7 に差し替え、
// 登録上限（256）がそれに依存していないことを下のテストで確認する。
vi.mock('@qwen-code/acp-bridge/channelControlTimeouts', () => ({
  MAX_DAEMON_WORKSPACES: 7,
}));

let scratch: string | undefined;

// 【補足】一時ディレクトリを作って記録し、afterEach で削除する。
function makeScratch(): string {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-workspaces-'));
  return scratch;
}

afterEach(() => {
  if (scratch) {
    fs.rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  }
});

describe('resolveSingleWorkspaceInput', () => {
  // 【補足】文字列でも要素 1 つの配列でも、そのパスを返す。
  it('preserves single-workspace inputs', () => {
    expect(resolveSingleWorkspaceInput('/repo/primary')).toBe('/repo/primary');
    expect(resolveSingleWorkspaceInput(['/repo/primary'])).toBe(
      '/repo/primary',
    );
  });

  // 【補足】未指定ならカレントディレクトリをワークスペースにする。
  it('falls back to process.cwd() when no workspace is supplied', () => {
    expect(resolveSingleWorkspaceInput(undefined)).toBe(process.cwd());
  });

  // 【補足】明示的な空配列は「未指定」とは区別してエラーにする。
  it('rejects an explicit empty workspace array', () => {
    expect(() => resolveSingleWorkspaceInput([])).toThrow(
      MissingWorkspaceInputError,
    );
  });

  // 【補足】正規化（シンボリックリンク解決等）後に同じパスになる指定は重複エラー。
  it('rejects duplicate canonical explicit workspaces', () => {
    const root = makeScratch();
    const workspace = fs.realpathSync(path.join(root));

    expect(() => resolveSingleWorkspaceInput([workspace, workspace])).toThrow(
      DuplicateWorkspaceInputError,
    );
  });

  // 【補足】親と子の指定は順序にかかわらず入れ子エラー。`..foo` のようにドットで始まる名前の
  // 子ディレクトリも（`..` と誤判定せず）配下として扱えることを確認する。
  it('rejects nested explicit workspaces in either order', () => {
    const root = makeScratch();
    const parent = path.join(root, 'parent');
    const child = path.join(parent, 'child');
    const dotPrefixedChild = path.join(parent, '..foo');
    fs.mkdirSync(child, { recursive: true });
    fs.mkdirSync(dotPrefixedChild);

    expect(() => resolveSingleWorkspaceInput([parent, child])).toThrow(
      NestedWorkspaceInputError,
    );
    expect(() => resolveSingleWorkspaceInput([child, parent])).toThrow(
      NestedWorkspaceInputError,
    );
    expect(() =>
      resolveSingleWorkspaceInput([parent, dotPrefixedChild]),
    ).toThrow(NestedWorkspaceInputError);
  });

  // 【補足】単一ワークスペース向け関数では、無関係な 2 つのディレクトリ指定も拒否する。
  it('rejects distinct non-nested explicit workspaces for single-workspace callers', () => {
    const root = makeScratch();
    const primary = path.join(root, 'primary');
    const secondary = path.join(root, 'secondary');
    fs.mkdirSync(primary);
    fs.mkdirSync(secondary);

    expect(() => resolveSingleWorkspaceInput([primary, secondary])).toThrow(
      MultipleWorkspaceInputError,
    );
  });

  // 【補足】パス正規化が権限エラー（EACCES）で失敗するパスが含まれていても、複数指定であること
  // 自体のエラー（MultipleWorkspaceInputError）を返すことを検証する。vi.doMock は vi.mock と違い
  // 巻き上げられないので、vi.resetModules() の後で動的 import した対象モジュールにだけ効く。
  it('lets single-workspace callers reject multiple inputs even if early canonicalization fails', async () => {
    const canonicalizationError = Object.assign(
      new Error('permission denied'),
      { code: 'EACCES' },
    );
    vi.resetModules();
    vi.doMock('@qwen-code/acp-bridge/workspacePaths', () => ({
      canonicalizeWorkspace: (workspace: string) => {
        if (workspace === '/inaccessible') {
          throw canonicalizationError;
        }
        return workspace;
      },
    }));
    try {
      const { MultipleWorkspaceInputError, resolveSingleWorkspaceInput } =
        await import('./workspace-inputs.js');

      expect(() =>
        resolveSingleWorkspaceInput(['/inaccessible', '/other']),
      ).toThrow(MultipleWorkspaceInputError);
    } finally {
      vi.doUnmock('@qwen-code/acp-bridge/workspacePaths');
      vi.resetModules();
    }
  });
});

describe('resolveWorkspaceInputs', () => {
  // 【補足】登録上限はモックした旧上限（7）ではなく 256 のまま。
  it('keeps registration independent of the legacy channel-control capacity', () => {
    expect(MAX_REGISTERED_WORKSPACES).toBe(256);
  });

  // 【補足】複数指定を許す関数では、入力順を保ったまま返す。
  it('keeps distinct non-nested explicit workspaces in input order', () => {
    const root = makeScratch();
    const primary = path.join(root, 'primary');
    const secondary = path.join(root, 'secondary');
    fs.mkdirSync(primary);
    fs.mkdirSync(secondary);

    expect(resolveWorkspaceInputs([primary, secondary])).toEqual([
      primary,
      secondary,
    ]);
  });

  // 【補足】複数指定を許す関数でも重複と入れ子は拒否する。
  it('still rejects duplicate and nested explicit workspaces', () => {
    const root = makeScratch();
    const parent = path.join(root, 'parent');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child, { recursive: true });

    expect(() => resolveWorkspaceInputs([parent, parent])).toThrow(
      DuplicateWorkspaceInputError,
    );
    expect(() => resolveWorkspaceInputs([parent, child])).toThrow(
      NestedWorkspaceInputError,
    );
  });
});

describe('resolveMaxRegisteredWorkspaces', () => {
  // 【補足】既定は 256。オプションが指定されていれば、環境変数が不正でも無視してオプションを使う。
  it('defaults to 256 and lets an explicit option override even invalid environment', () => {
    expect(resolveMaxRegisteredWorkspaces(undefined, {})).toBe(256);
    expect(
      resolveMaxRegisteredWorkspaces(2, {
        QWEN_SERVE_MAX_WORKSPACES: 'invalid',
      }),
    ).toBe(2);
  });
  // 【補足】環境変数は前後空白・先頭ゼロ付きの 10 進整数を受け付ける。
  it.each(['1', '25', '26', '256', ' 00256 '])(
    'accepts decimal capacity %s',
    (raw) => {
      expect(
        resolveMaxRegisteredWorkspaces(undefined, {
          QWEN_SERVE_MAX_WORKSPACES: raw,
        }),
      ).toBe(Number(raw));
    },
  );
  // 【補足】空、0 以下、小数、指数表記、16 進、NaN/Infinity、上限超過、符号付きは拒否する。
  it.each([
    '',
    ' ',
    '0',
    '-1',
    '1.5',
    '1e2',
    '0x10',
    'NaN',
    'Infinity',
    '257',
    '+2',
  ])('rejects invalid environment %j', (raw) => {
    expect(() =>
      resolveMaxRegisteredWorkspaces(undefined, {
        QWEN_SERVE_MAX_WORKSPACES: raw,
      }),
    ).toThrow(/QWEN_SERVE_MAX_WORKSPACES/);
  });
  // 【補足】オプション値も 1〜256 の整数以外は拒否する。
  it.each([0, -1, 1.5, NaN, Infinity, 257])(
    'rejects invalid option %s',
    (value) => {
      expect(() => resolveMaxRegisteredWorkspaces(value, {})).toThrow(
        /integer from 1 to 256/,
      );
    },
  );
  // 【補足】エラーメッセージには不正値の出どころ（環境変数かオプションか）を正しく示す。
  it('names the configuration source that supplied the invalid value', () => {
    expect(() =>
      resolveMaxRegisteredWorkspaces(undefined, {
        QWEN_SERVE_MAX_WORKSPACES: ' abc ',
      }),
    ).toThrow('Invalid QWEN_SERVE_MAX_WORKSPACES=" abc "');
    expect(() => resolveMaxRegisteredWorkspaces(300, {})).toThrow(
      'Invalid maxRegisteredWorkspaces option 300',
    );
    expect(() => resolveMaxRegisteredWorkspaces(300, {})).not.toThrow(
      /QWEN_SERVE_MAX_WORKSPACES/,
    );
  });
});
