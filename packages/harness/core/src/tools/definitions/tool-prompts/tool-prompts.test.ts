/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Read / Edit / Write ツールの説明文（モデルに渡すツール description）のテスト。
// 説明文には 2 種類のバンドル（bundle）がある:
// - 'full': 詳細な通常版
// - 'lean': トークンを節約する簡潔版（prompts/bundle-resolver.ts の SIMPLE_SYSTEM_PROMPT 環境変数などで選ばれる）
// ツール説明はモデルの振る舞いを直接左右する「プロンプトの一部」なので、
// 重要な指示（例: 絶対パス必須、編集前に Read 必須）が簡潔版でも欠けていないことをここで固定している。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getReadFileDescription } from './read-file.js';
import { getReplaceDescription } from './edit.js';
import { getWriteFileDescription } from './write-file.js';
import { ReadFileTool } from '../../read-file.js';
import { EditTool } from '../../edit.js';
import { WriteFileTool } from '../../write-file.js';
import type { Config } from '../../../config/config.js';
import { SIMPLE_SYSTEM_PROMPT_ENV } from '../../../prompts/bundle-resolver.js';

// 【補足】vi.stubEnv で書き換えた環境変数をテストごとに元に戻す。
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getReadFileDescription', () => {
  // 【補足】Read の説明文が「必要な部分だけ読む」方針を含み、「ファイル全体を読むのを推奨」という古い指示を含まないこと、
  // そして lean 版が full 版より短いことを確認する。
  it('provides concise Read guidance with bounded whole-file and targeted reads', () => {
    const full = getReadFileDescription('full');
    const lean = getReadFileDescription('lean');

    expect(lean).toContain('Reads a file from the local filesystem.');
    expect(lean).toContain('`file_path` must be an absolute path');
    for (const description of [full, lean]) {
      expect(description).toContain(
        'When you already know which part of the file you need, only read that part.',
      );
      expect(description).not.toContain('recommended to read the whole file');
    }
    expect(lean).toContain('Jupyter notebooks');
    expect(lean).toContain('Reads up to 2000 lines by default.');
    expect(full).toContain(
      'By default, it reads up to 2000 lines starting from the beginning of the file',
    );
    expect(lean.length).toBeLessThan(full.length);
  });

  // 【補足】編集直後の「確認のための再読み込み」を禁じる文言があることを確認する。
  // 無駄な Read はトークンとターンを消費するため、モデルにやらせないようにしている。
  it('discourages a redundant verification read after a successful edit', () => {
    expect(getReadFileDescription()).toContain(
      'Do NOT re-read a file you just edited to verify — Edit/Write would have errored if the change failed, and the harness tracks file state for you.',
    );
  });
});

describe('Edit and Write Lean descriptions', () => {
  // 【補足】lean 版 Edit 説明でも「完全一致置換」「インデント込み」「Read 出力の行番号+タブを除く」
  // 「replace_all」の指示が残り、旧パラメータ名 allow_multiple が出てこないことを確認する。
  it('keeps exact-match and parameter guidance in the Lean Edit description', () => {
    const full = getReplaceDescription('full');
    const lean = getReplaceDescription('lean');

    expect(lean).toContain('exact string replacement');
    expect(lean).toContain('including indentation');
    expect(lean).toContain('line number + tab');
    expect(lean).toContain('`replace_all: true`');
    expect(lean).not.toContain('allow_multiple');
    expect(lean.length).toBeLessThan(full.length);
  });

  // 【補足】full / lean それぞれの Edit 説明に「編集前に Read が必要」という文言が入っていることを確認する。
  // `as const` によりタプルの要素型がリテラル型になり、bundle 引数が 'full' | 'lean' として型チェックされる。
  it.each([
    [
      'full',
      'You must use your `Read` tool at least once in the conversation before editing. This tool will error if you attempt an edit without reading the file.',
    ],
    [
      'lean',
      'You must Read the file in this conversation before editing, or the call will fail.',
    ],
  ] as const)(
    'describes reading before editing in %s Edit',
    (bundle, guidance) => {
      expect(getReplaceDescription(bundle)).toContain(guidance);
    },
  );

  // 【補足】full 版 Write 説明の「先に Read せよ」は作業ディレクトリ外の既存ファイルに限定されていることを確認する。
  it('keeps the working-directory scope in the full Write description', () => {
    expect(getWriteFileDescription('full')).toContain(
      'If this is an existing file outside the working directory',
    );
    expect(getWriteFileDescription('full')).not.toContain(
      'If this is an existing file, you MUST use the Read tool first',
    );
  });

  // 【補足】lean 版 Write 説明は「新規作成と全体置換に使い、部分変更は Edit を使え」と案内することを確認する。
  it('reserves Lean Write for new files and complete replacements', () => {
    const full = getWriteFileDescription('full');
    const lean = getWriteFileDescription('lean');

    expect(lean).toContain('overwriting if one exists');
    expect(lean).toContain('creating a new file');
    expect(lean).toContain('fully replacing');
    expect(lean).toContain('For partial changes, use Edit instead');
    expect(lean.length).toBeLessThan(full.length);
  });

  // 【補足】SIMPLE_SYSTEM_PROMPT 環境変数を '1' にした状態で、3 つのツールの getSchema() が
  // 既存の lean バンドル解決処理を経由して lean 版の説明文を返すこと（個別に分岐を持っていないこと）を確認する。
  it('routes all three tool schemas through the existing Lean bundle resolver', () => {
    vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, '1');
    const config = {} as Config;

    const descriptions = [
      new ReadFileTool(config).getSchema('lean-model').description ?? '',
      new EditTool(config).getSchema('lean-model').description ?? '',
      new WriteFileTool(config).getSchema('lean-model').description ?? '',
    ];

    expect(descriptions[0]).not.toContain('You can access any file directly');
    expect(descriptions[1]).toContain('`replace_all: true`');
    expect(descriptions[2]).toContain('For partial changes, use Edit instead');
  });
});
