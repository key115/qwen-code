/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BOM（Byte Order Mark: ファイル先頭のエンコーディング識別バイト列）付きファイルの
// 読み書きを end-to-end で検証する統合テスト。
// - 読み取り: UTF-8 / UTF-16 LE・BE / UTF-32 LE・BE の各 BOM 付きファイルを read_file で読ませ、
//   バイナリ扱いされずに正しくデコードされたテキストがモデルへ送られること。
// - 書き込み: 既存の BOM 付きファイルを編集・上書きしても BOM が保持されること、
//   設定 general.defaultFileEncoding: 'utf-8-bom' のとき新規ファイルに BOM が付くこと。
// エンコーディング判定は packages/core/src/utils/encoding.ts や fileUtils.ts 周辺で行われる。
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runForcedToolCallScenario, TestRig } from '../test-helper.js';
import { fakeToolCall } from '../fake-openai-server.js';

// Windows skip (Option A: avoid infra scope)
// Windows ではスキップする（案 A: インフラ側の対応範囲を避けるため）
// 【補足】`d` は条件に応じて describe か describe.skip を指す関数変数（関数を値として扱える JavaScript の特徴）。
const d = process.platform === 'win32' ? describe.skip : describe;

// BOM encoders
// BOM 付きエンコーダー
// 【補足】文字列を各エンコーディングのバイト列に変換し、先頭に対応する BOM を付けた Buffer を返す。
// Node.js の Buffer は UTF-16BE / UTF-32 を直接サポートしないため、UTF-16BE は LE を swap16() で
// バイト順反転し、UTF-32 はコードポイントを 4 バイトずつ手動で詰めている（`>>>` は符号なし右シフト）。
const utf8BOM = (s: string) =>
  Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')]);
const utf16LE = (s: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
const utf16BE = (s: string) => {
  const bom = Buffer.from([0xfe, 0xff]);
  const le = Buffer.from(s, 'utf16le');
  le.swap16();
  return Buffer.concat([bom, le]);
};
const utf32LE = (s: string) => {
  const bom = Buffer.from([0xff, 0xfe, 0x00, 0x00]);
  const cps = Array.from(s, (c) => c.codePointAt(0)!);
  const payload = Buffer.alloc(cps.length * 4);
  cps.forEach((cp, i) => {
    const o = i * 4;
    payload[o] = cp & 0xff;
    payload[o + 1] = (cp >>> 8) & 0xff;
    payload[o + 2] = (cp >>> 16) & 0xff;
    payload[o + 3] = (cp >>> 24) & 0xff;
  });
  return Buffer.concat([bom, payload]);
};
const utf32BE = (s: string) => {
  const bom = Buffer.from([0x00, 0x00, 0xfe, 0xff]);
  const cps = Array.from(s, (c) => c.codePointAt(0)!);
  const payload = Buffer.alloc(cps.length * 4);
  cps.forEach((cp, i) => {
    const o = i * 4;
    payload[o] = (cp >>> 24) & 0xff;
    payload[o + 1] = (cp >>> 16) & 0xff;
    payload[o + 2] = (cp >>> 8) & 0xff;
    payload[o + 3] = cp & 0xff;
  });
  return Buffer.concat([bom, payload]);
};

let rig: TestRig;
let dir: string;

d('BOM end-to-end integration', () => {
  beforeAll(async () => {
    rig = new TestRig();
    await rig.setup('bom-integration');
    dir = rig.testDir!;
  });

  afterAll(async () => {
    await rig.cleanup();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】ファイルを書き込み、偽サーバー経由で read_file の呼び出しを強制し、最後のモデルリクエストの
  // messages（ツール結果を含む）に期待テキストが含まれるか検証する共通ヘルパー。
  // expectedText が null の場合は、逆にバイナリとして扱われたこと（binary 等の文言）を期待する。
  // `requests.at(-1)` は配列の末尾要素を取る（Java の list.get(list.size() - 1) に相当）。
  async function runAndAssert(
    filename: string,
    content: Buffer,
    expectedText: string | null,
  ) {
    const filePath = join(dir, filename);
    writeFileSync(filePath, content);
    const prompt = `read the file ${filename} and output its exact contents`;
    const requests = await runForcedToolCallScenario({
      rig,
      toolCall: fakeToolCall('read_file', { file_path: filePath }),
      prompt,
      finalResponse: 'Done.',
    });
    const output = JSON.stringify(requests.at(-1)?.['messages'] ?? '');
    const lower = output.toLowerCase();
    if (expectedText === null) {
      expect(
        lower.includes('binary') ||
          lower.includes('skipped binary file') ||
          lower.includes('cannot display'),
      ).toBeTruthy();
    } else {
      expect(output.includes(expectedText)).toBeTruthy();
      expect(lower.includes('skipped binary file')).toBeFalsy();
    }
  }

  // 【補足】以下 5 つは、各 BOM 付きファイルの内容が正しくデコードされてモデルに渡ることを検証する。
  it('UTF-8 BOM', async () => {
    await runAndAssert('utf8.txt', utf8BOM('BOM_OK UTF-8'), 'BOM_OK UTF-8');
  });

  it('UTF-16 LE BOM', async () => {
    await runAndAssert(
      'utf16le.txt',
      utf16LE('BOM_OK UTF-16LE'),
      'BOM_OK UTF-16LE',
    );
  });

  it('UTF-16 BE BOM', async () => {
    await runAndAssert(
      'utf16be.txt',
      utf16BE('BOM_OK UTF-16BE'),
      'BOM_OK UTF-16BE',
    );
  });

  it('UTF-32 LE BOM', async () => {
    await runAndAssert(
      'utf32le.txt',
      utf32LE('BOM_OK UTF-32LE'),
      'BOM_OK UTF-32LE',
    );
  });

  it('UTF-32 BE BOM', async () => {
    await runAndAssert(
      'utf32be.txt',
      utf32BE('BOM_OK UTF-32BE'),
      'BOM_OK UTF-32BE',
    );
  });

  it('should preserve UTF-8 BOM when editing existing file', async () => {
    // Create a file with UTF-8 BOM and Chinese content
    // UTF-8 BOM と中国語の内容を持つファイルを作成する
    // 【補足】このテストと次のテストは偽サーバーではなく実モデルに依頼している。
    const originalContent =
      '// 这是一个测试文件\n// 包含中文注释\nfunction test() {\n  return "hello";\n}\n';
    const fileWithBOM = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(originalContent, 'utf8'),
    ]);

    const filename = 'bom-test.js';
    writeFileSync(join(dir, filename), fileWithBOM);

    // Ask Qwen Code to edit the file
    // Qwen Code にファイルの編集を依頼する
    // 【補足】【注意: 実装との差異】編集ツールの実際の名前は 'edit'（packages/core/src/tools/tool-names.ts）で、
    // 'edit_file' の呼び出しは記録されない可能性が高い。waitForToolCall の戻り値は検証していないため、
    // ここは単にタイムアウトまで待つだけになっている【推測】。結果は下のファイル内容の検証で判定される。
    const prompt = `edit the file ${filename} to change the return value from "hello" to "world"`;
    await rig.run(prompt);
    await rig.waitForToolCall('edit_file');

    // Read the modified file as raw bytes
    // 変更後のファイルを生のバイト列として読み込む
    const modifiedBuffer = readFileSync(join(dir, filename));

    // Verify BOM is preserved (first 3 bytes should be EF BB BF)
    // BOM が保持されていることを検証する（先頭 3 バイトが EF BB BF であるべき）
    expect(modifiedBuffer[0]).toBe(0xef);
    expect(modifiedBuffer[1]).toBe(0xbb);
    expect(modifiedBuffer[2]).toBe(0xbf);

    // Verify the content was actually changed to include 'world'
    // 内容が実際に 'world' を含むよう変更されたことを検証する
    const modifiedContent = modifiedBuffer.toString('utf8');
    expect(modifiedContent).toContain('world');
  });

  it('should preserve UTF-8 BOM when overwriting file with write_file', async () => {
    // Create a file with UTF-8 BOM
    // UTF-8 BOM 付きのファイルを作成する
    const originalContent = '// Original BOM file\nconst x = 1;\n';
    const fileWithBOM = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(originalContent, 'utf8'),
    ]);

    const filename = 'bom-overwrite.js';
    writeFileSync(join(dir, filename), fileWithBOM);

    // Ask Qwen Code to overwrite the file with new content
    // Qwen Code に新しい内容でファイルを上書きするよう依頼する
    const prompt = `overwrite the file ${filename} with: const y = 2;\n// new content`;
    await rig.run(prompt);
    await rig.waitForToolCall('write_file');

    // Read the modified file as raw bytes
    // 変更後のファイルを生のバイト列として読み込む
    const modifiedBuffer = readFileSync(join(dir, filename));

    // Verify BOM is preserved (first 3 bytes should be EF BB BF)
    // BOM が保持されていることを検証する（先頭 3 バイトが EF BB BF であるべき）
    expect(modifiedBuffer[0]).toBe(0xef);
    expect(modifiedBuffer[1]).toBe(0xbb);
    expect(modifiedBuffer[2]).toBe(0xbf);

    // Verify the new content includes 'const y = 2'
    // 新しい内容に 'const y = 2' が含まれることを検証する
    const modifiedContent = modifiedBuffer.toString('utf8');
    expect(modifiedContent).toContain('const y = 2');
  });
});

describe('BOM with defaultFileEncoding configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should create new file with BOM when defaultFileEncoding is utf-8-bom', async () => {
    // 【補足】既定のファイルエンコーディングを utf-8-bom に設定すると、write_file で新規作成したファイルの先頭に
    // UTF-8 BOM が付くことを、偽サーバーで write_file 呼び出しを強制して検証する。
    const rigWithBOM = new TestRig();
    await rigWithBOM.setup('bom-default-encoding', {
      settings: {
        general: {
          defaultFileEncoding: 'utf-8-bom',
        },
      },
    });

    const filename = 'new-file-with-bom.js';
    const filePath = join(rigWithBOM.testDir!, filename);

    await runForcedToolCallScenario({
      rig: rigWithBOM,
      toolCall: fakeToolCall('write_file', {
        file_path: filePath,
        content: 'const greeting = "hello";',
      }),
      prompt: `create a new file called ${filename} with content: const greeting = "hello";`,
      finalResponse: 'Done.',
    });

    // Read the created file as raw bytes
    // 作成されたファイルを生のバイト列として読み込む
    const fileBuffer = readFileSync(filePath);

    // Verify BOM is present (first 3 bytes should be EF BB BF)
    // BOM が存在することを検証する（先頭 3 バイトが EF BB BF であるべき）
    expect(fileBuffer[0]).toBe(0xef);
    expect(fileBuffer[1]).toBe(0xbb);
    expect(fileBuffer[2]).toBe(0xbf);

    // Verify the content includes the expected string
    // 内容に期待する文字列が含まれることを検証する
    const fileContent = fileBuffer.toString('utf8');
    expect(fileContent).toContain('const greeting');

    await rigWithBOM.cleanup();
  });
});
