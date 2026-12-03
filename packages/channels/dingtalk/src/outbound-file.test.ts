// 【補足】このファイルの役割: ./outbound-file.ts（エージェントの返信に含まれる `[FILE: /絶対パス]`
// マーカーを本文から取り除き、そのファイルを検証して DingTalk にアップロードする仕組み）のテスト。
// - OutboundFileProjector / projectFileText: マーカー行の抽出と、本文からの除去（パスを利用者に見せない）
// - readValidatedFile: 許可ディレクトリ（ワークスペース・OS の一時ディレクトリ・/tmp）内の通常ファイルだけを
//   読むセキュリティ検査（相対パス・範囲外・シンボリックリンクでの脱出・空/巨大ファイルを拒否）
// - safeFileName / uploadDingTalkFile: ファイル名の無害化と、アップロード API 呼び出し・エラー時のトークン秘匿
// 実際の呼び出し元は ./DingtalkAdapter.ts の返信送信処理。検査が緩むとエージェントが任意のファイル
// （秘密鍵など）をチャットへ送れてしまうため、境界を厳密に固定している。
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FILES_PER_RESPONSE,
  OutboundFileProjector,
  projectFileText,
  readValidatedFile,
  safeFileName,
  uploadDingTalkFile,
} from './outbound-file.js';

// 【補足】OutboundFileProjector はストリーミングで少しずつ届くテキストを処理する。append() は
// 「利用者に表示してよい部分」を返し、complete() で残りを確定、result() で抽出したパスを得る。
describe('OutboundFileProjector', () => {
  // 【補足】ストリームの区切りが '[FILE:' の途中（'[', '[F', '[FI' …）に来ても、1 つ目のチャンクの
  // 出力にパスが漏れないことを全分割位置について確認する（マーカーかどうか判定できるまで出力を保留する）。
  it('keeps every split of the reserved opening path-free', () => {
    const input = 'before\n[FILE: /workspace/report.txt]\nafter';
    for (let split = 0; split <= '[FILE:'.length; split++) {
      const projector = new OutboundFileProjector();
      const opening = input.indexOf('[FILE:');
      const chunks = [
        input.slice(0, opening + split),
        input.slice(opening + split),
      ];
      const safeChunks = chunks.map((chunk) => projector.append(chunk));
      const safe = safeChunks.join('') + projector.complete();
      expect(safeChunks[0]).not.toContain('/workspace/report.txt');
      expect(safeChunks[1]).not.toContain('/workspace/report.txt');
      expect(projector.result(safe)).toMatchObject({
        text: 'before\n\nafter',
        paths: ['/workspace/report.txt'],
      });
    }
  });

  // 【補足】マーカーは「行全体が `[FILE: <パス>]`」の形だけ有効。壊れた形は修復せずに無効扱い
  // （invalidMarkers を数え、本文からは除去）にすることを入力パターンごとに確認する:
  // - 行全体がマーカー → パスとして採用
  // - 行の途中にある / `FILE:` の後に空白が無い / 閉じ括弧が無い → 無効（パスは採用しない）
  // - 末尾が '[' や '[FI' で終わるだけ → マーカーではないのでそのまま残す
  // `$input` はテスト名に各ケースの input 値を埋め込む vitest の書式。
  it.each([
    {
      input: '[FILE: /tmp/a.txt]',
      text: '',
      paths: ['/tmp/a.txt'],
      invalidMarkers: 0,
    },
    {
      input: 'prefix [FILE: /tmp/a.txt] suffix\nnext',
      text: 'prefix \nnext',
      paths: [],
      invalidMarkers: 1,
    },
    {
      input: '[FILE:/tmp/a.txt]\nnext',
      text: '\nnext',
      paths: [],
      invalidMarkers: 1,
    },
    {
      input: '[FILE: /tmp/a.txt',
      text: '',
      paths: [],
      invalidMarkers: 1,
    },
    {
      input: 'answer ends here [',
      text: 'answer ends here [',
      paths: [],
      invalidMarkers: 0,
    },
    {
      input: 'answer ends here [FI',
      text: 'answer ends here [FI',
      paths: [],
      invalidMarkers: 0,
    },
  ])('projects $input without repairing it', ({ input, ...expected }) => {
    expect(projectFileText(input)).toMatchObject(expected);
  });

  // 【補足】内側のマーカーを除去した結果、前後がつながって新しいマーカーらしき文字列
  // （'[FI' + 'LE: /tmp/outer]'）ができても、もう一度スキャンして採用してはならない。
  // 再スキャンすると、細工した入力で検査をすり抜けるパスを作れてしまう。
  it('does not rescan text joined by a redaction', () => {
    expect(projectFileText('[FI[FILE: /tmp/inner]\nLE: /tmp/outer]\n')).toEqual(
      {
        text: '[FI\nLE: /tmp/outer]\n',
        paths: [],
        invalidMarkers: 1,
        excessMarkers: 0,
        markerCount: 1,
      },
    );
  });

  // 【補足】1 回の返信で送れるファイル数は MAX_FILES_PER_RESPONSE（5）まで。超過分は excessMarkers として
  // 数えて捨てる。また、極端に長いパスの行は無効扱いにし、どちらの場合も本文にパスを残さない。
  it('bounds accepted paths and rejects oversized reserved lines', () => {
    const markers = Array.from(
      { length: MAX_FILES_PER_RESPONSE + 2 },
      (_, index) => `[FILE: /tmp/${index}.txt]`,
    ).join('\n');
    const projected = projectFileText(
      `${markers}\n[FILE: /${'x'.repeat(5000)}]`,
    );
    expect(projected.paths).toHaveLength(MAX_FILES_PER_RESPONSE);
    expect(projected.excessMarkers).toBe(2);
    expect(projected.invalidMarkers).toBe(1);
    expect(projected.text).not.toContain('/tmp/');
    expect(projected.text).not.toContain('x'.repeat(100));
  });
});

// 【補足】送信対象ファイルの検証とアップロード。readValidatedFile(パス, ワークスペース) は、
// 許可ディレクトリ外・相対パス・通常ファイル以外・空・20MB 超のファイルを例外で拒否する。
describe('outbound file validation and upload', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】正常系: ワークスペース（process.cwd()）配下の package.json を読み、ファイル名と種別（拡張子）が
  // 取れることを確認する。
  it('reads a non-empty regular file under the workspace', () => {
    const workspace = process.cwd();
    const file = readValidatedFile(join(workspace, 'package.json'), workspace);
    expect(file).toMatchObject({
      fileName: 'package.json',
      fileType: 'json',
    });
    expect(file.data.length).toBeGreaterThan(0);
  });

  // 【補足】POSIX 環境では /tmp も許可ディレクトリ。Windows では /tmp が無いので skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'reads a file from the POSIX /tmp directory',
    () => {
      const dir = mkdtempSync('/tmp/dingtalk-outbound-file-');
      const path = join(dir, '0902test.md');
      writeFileSync(path, 'caosini');
      try {
        expect(readValidatedFile(path, process.cwd())).toMatchObject({
          fileName: '0902test.md',
          fileType: 'md',
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】相対パスと、許可ディレクトリ外（node 実行ファイルのパス）を拒否することを確認する。
  it.each([
    ['relative path', 'report.txt', 'File path must be absolute'],
    ['outside root', process.execPath, 'outside allowed directories'],
  ])('rejects a %s', (_name, path, message) => {
    expect(() => readValidatedFile(path, tmpdir())).toThrow(message);
  });

  // 【補足】許可ディレクトリ内に置いたシンボリックリンクが外部ファイルを指していても、
  // 実体パス（realpath）で判定して拒否する。リンクを使った脱出（path traversal）対策。
  it.skipIf(process.platform === 'win32')(
    'rejects a symlink that escapes an allowed directory',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'dingtalk-file-symlink-'));
      const link = join(dir, 'outside');
      symlinkSync(process.execPath, link);
      try {
        expect(() => readValidatedFile(link, dir)).toThrow(
          'outside allowed directories',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】truncateSync でファイルを 20MB + 1 バイトに伸ばし（実データは書かずに済む）、上限超過を確認する。
  it('rejects empty, directory, and oversized files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dingtalk-file-bounds-'));
    const empty = join(dir, 'empty.txt');
    const large = join(dir, 'large.bin');
    writeFileSync(empty, '');
    writeFileSync(large, 'x');
    truncateSync(large, 20 * 1024 * 1024 + 1);
    try {
      expect(() => readValidatedFile(empty, dir)).toThrow('File is empty');
      expect(() => readValidatedFile(dir, dir)).toThrow('Not a regular file');
      expect(() => readValidatedFile(large, dir)).toThrow('File is too large');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】ファイル名は受領通知や送信ペイロードに埋め込まれるため、改行や ']' など表示・構文を壊す文字を
  // '_' に置き換える。パスのディレクトリ部分も取り除く。
  it('sanitizes file names used in receipts and payloads', () => {
    expect(safeFileName('/tmp/repor\nt].txt')).toBe('repor_t_.txt');
  });

  // 【補足】DingTalk の media/upload API に type=file で送り、返ってきた media_id を返すことを確認する。
  it('uploads as file media and returns the media id', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ errcode: 0, media_id: '@file-id' })),
      );

    await expect(
      uploadDingTalkFile(
        { data: Buffer.from('x'), fileName: 'a.txt', fileType: 'txt' },
        'secret',
      ),
    ).resolves.toBe('@file-id');
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('type=file');
  });

  // 【補足】認証エラー（errcode 40014 など）のとき、エラーメッセージにアクセストークンを含めず、
  // authFailure: true を付けて呼び出し元が「認証失敗」と判別できるようにする。
  it('redacts the access token from upload errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ errcode: 40014, errmsg: 'bad secret-token' }),
      ),
    );

    await expect(
      uploadDingTalkFile(
        { data: Buffer.from('x'), fileName: 'a.txt', fileType: 'txt' },
        'secret-token',
      ),
    ).rejects.toMatchObject({
      authFailure: true,
      message: expect.not.stringContaining('secret-token'),
    });
  });
});
