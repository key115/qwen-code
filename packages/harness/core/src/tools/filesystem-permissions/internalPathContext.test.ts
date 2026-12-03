// 【補足】このファイルの役割: internalPaths.ts の内部パス判定関数が、引数で注入（inject）された
// パス設定（paths）だけに基づいて動くことを検証する。
// 「内部パス」とは Qwen Code 自身が管理するファイル（todo.md、plan ファイル、アップロード、
// MCP ツール出力など）で、権限確認なしに読み書きを認める例外扱いの対象。
// 設定ディレクトリ名が .qwen 以外（ここでは .custom）でも正しく動くこと、
// そして設定が欠けている場合は例外を一切与えない（安全側に倒す）ことが重要。
// 本番では filesystem.ts の checkRead/WritePermissionForPath から使われる。
import { describe, expect, it } from 'vitest';
import {
  checkEditableInternalPath,
  checkReadableInternalPath,
  isMcpToolOutputPath,
} from './internalPaths.js';

describe('injected internal path context', () => {
  const cwd = '/repo';
  // 【補足】注入するパス設定。既定の .qwen ではなく .custom を使い、ハードコードに頼っていないことを確かめる。
  // mcpOutputDirName は MCP ツールの大きな出力を保存するディレクトリ名。
  const paths = {
    projectConfigDir: '/repo/.custom',
    userConfigDir: '/home/user/.custom',
    projectStorageDir: '/storage/project',
    plansDir: '/plans',
    inboundUploadDir: '/uploads/session',
    mcpOutputDirName: 'custom-mcp-outputs',
  };

  // 【補足】todo.md は編集可、settings.json は「読み取りのみ可・編集不可」（権限ルールを含むため）、
  // hooks.json は内部パス扱いしない（＝通常の権限確認を通す）。
  it('uses injected project paths and retains read-only settings', () => {
    expect(checkEditableInternalPath('/repo/.custom/todo.md', cwd, paths)).toBe(
      true,
    );
    expect(
      checkReadableInternalPath('/repo/.custom/settings.json', cwd, paths),
    ).toBe(true);
    expect(
      checkEditableInternalPath('/repo/.custom/settings.json', cwd, paths),
    ).toBe(false);
    expect(
      checkEditableInternalPath('/repo/.custom/hooks.json', cwd, paths),
    ).toBe(false);
  });

  // 【補足】設定が空（{}）なら、たとえ .qwen/todo.md でも例外扱いしない。暗黙の既定値で許可しないこと。
  it('does not grant internal exemptions when path fields are missing', () => {
    expect(checkReadableInternalPath('/repo/.qwen/todo.md', cwd, {})).toBe(
      false,
    );
    expect(checkEditableInternalPath('/repo/.qwen/todo.md', cwd, {})).toBe(
      false,
    );
  });

  // 【補足】plans ディレクトリでは .md だけ編集可（.sh などの実行可能ファイルは不可）。
  // アップロードされたファイル（inboundUploadDir）は読み取りのみ可。
  it('preserves plan file restrictions and read-only upload paths', () => {
    expect(checkEditableInternalPath('/plans/plan.md', cwd, paths)).toBe(true);
    expect(checkEditableInternalPath('/plans/script.sh', cwd, paths)).toBe(
      false,
    );
    expect(
      checkReadableInternalPath('/uploads/session/file.txt', cwd, paths),
    ).toBe(true);
    expect(
      checkEditableInternalPath('/uploads/session/file.txt', cwd, paths),
    ).toBe(false);
  });

  // 【補足】MCP 出力ディレクトリは親の場所を問わず、パスの「セグメント（区切り単位）」として
  // 大文字小文字を無視して一致すれば対象。`custom-mcp-outputs-other` のような前方一致は対象外。
  it('retains case-insensitive MCP fragment matching under arbitrary parents', () => {
    expect(
      isMcpToolOutputPath('/arbitrary/CUSTOM-MCP-OUTPUTS/file.txt', paths),
    ).toBe(true);
    expect(
      isMcpToolOutputPath(
        '/arbitrary/custom-mcp-outputs-other/file.txt',
        paths,
      ),
    ).toBe(false);
  });
});
