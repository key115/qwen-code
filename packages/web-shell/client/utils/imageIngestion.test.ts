// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import {
  dedupeAttachmentName,
  extractFileTransfer,
  normalizeImageMediaType,
  normalizeTextMediaType,
  readImageTransfer,
  readFileTransfer,
  sanitizeAttachmentName,
} from './imageIngestion';

// 【補足】このファイルの役割: utils/imageIngestion.ts のテスト（jsdom で File / FileReader を使う）。
// 入力欄へのドラッグ＆ドロップや貼り付け（paste）で渡されたファイルを、プロンプトの添付として取り込む処理。
// hooks/useComposerCore.ts から呼ばれる。主な流れ:
//   1. extractFileTransfer: ブラウザの DataTransfer から画像候補・その他ファイル候補・拒否理由を振り分ける。
//      claimed=true なら「このイベントはファイル取り込みとして処理した」（＝ブラウザ既定の貼り付けを抑止する）。
//   2. readImageTransfer: 画像を base64 に読み込む（モデルへ画像として送る）。同時読み込み数とサイズ上限あり。
//   3. readFileTransfer: 画像以外はバイト列のまま添付として保持する（テキストとして解釈し直さない）。
//   4. sanitizeAttachmentName / dedupeAttachmentName: デーモンが受け付ける安全な添付名に整える。
// MIME タイプ（Content-Type）は OS やブラウザによって空・誤り・独自表記があるため、拡張子と併用して正規化する。

// 【補足】DataTransfer の偽物を作るヘルパー。jsdom の DataTransfer は自由に組み立てにくいため、
// 必要な files / items / types だけを持つオブジェクトを `as unknown as DataTransfer` で型変換している。
function transfer({
  files = [],
  items = [],
  types = [],
}: {
  files?: File[];
  items?: Array<{
    kind: string;
    type: string;
    getAsFile: () => File | null;
  }>;
  types?: string[];
}): DataTransfer {
  return { files, items, types } as unknown as DataTransfer;
}

describe('image ingestion', () => {
  // 【補足】[ブラウザ申告の MIME, ファイル名, 正規化後の MIME] の表。
  // 大文字や x-bmp 等の別名は標準形にし、MIME が空・octet-stream なら拡張子で判断する。
  // 対応形式は bmp / gif / jpeg / png / webp のみ。画像でないと申告されたものや
  // SVG（対応表にない。テキスト扱いの拡張子リストに入っている）は undefined。
  it.each([
    ['image/png', 'photo.bin', 'image/png'],
    ['IMAGE/JPEG', 'photo.bin', 'image/jpeg'],
    ['image/x-bmp', 'photo.bin', 'image/bmp'],
    ['image/x-ms-bmp', 'photo.bin', 'image/bmp'],
    ['', 'photo.BMP', 'image/bmp'],
    ['application/octet-stream', 'photo.webp', 'image/webp'],
    ['text/plain', 'photo.png', undefined],
    ['', 'photo.svg', undefined],
  ])('normalizes %s and %s', (type, name, expected) => {
    expect(normalizeImageMediaType(type, name)).toBe(expected);
  });

  // 【補足】DataTransfer は同じファイルを files と items の両方で公開することがある。
  // files を正とし、items 側の getAsFile は呼ばない（同じ画像が 2 枚添付されるのを防ぐ）。
  it('uses files as the authoritative source without duplicating item files', () => {
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const getAsFile = vi.fn(() => file);
    const result = extractFileTransfer(
      transfer({
        files: [file],
        items: [{ kind: 'file', type: 'image/png', getAsFile }],
        types: ['Files'],
      }),
      'drop',
    );

    expect(result.claimed).toBe(true);
    expect(result.imageCandidates).toHaveLength(1);
    expect(getAsFile).not.toHaveBeenCalled();
  });

  it('accepts arbitrary files for both drops and pastes', () => {
    const file = new File(['zip'], 'archive.zip', { type: 'application/zip' });
    const dataTransfer = transfer({ files: [file], types: ['Files'] });

    expect(extractFileTransfer(dataTransfer, 'drop')).toMatchObject({
      claimed: true,
      imageCandidates: [],
      fileCandidates: [{ file, mediaType: 'application/zip' }],
      rejected: [],
    });
    expect(extractFileTransfer(dataTransfer, 'paste').claimed).toBe(true);
  });

  // 【補足】クリップボードに画像はあるがファイルとして取り出せない（getAsFile が null）場合も、
  // イベントは処理済み（claimed）とし、理由 'unavailable' で拒否を報告する（ユーザーに通知するため）。
  it('claims a supported clipboard item that cannot expose its file', () => {
    const result = extractFileTransfer(
      transfer({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
        types: ['Files'],
      }),
      'paste',
    );

    expect(result).toMatchObject({
      claimed: true,
      imageCandidates: [],
      rejected: [{ reason: 'unavailable' }],
    });
  });

  // 【補足】types に 'Files' があるのに実体がない場合も claimed + unavailable。
  // 'text/plain' だけの普通のテキスト貼り付けは claimed=false で、ブラウザ既定の処理に任せる。
  it('claims an advertised file payload and reports unavailable paste data', () => {
    const dataTransfer = transfer({ types: ['Files'] });
    expect(extractFileTransfer(dataTransfer, 'paste')).toEqual({
      claimed: true,
      imageCandidates: [],
      fileCandidates: [],
      rejected: [{ reason: 'unavailable' }],
    });
    expect(extractFileTransfer(dataTransfer, 'drop').claimed).toBe(true);
    expect(
      extractFileTransfer(transfer({ types: ['text/plain'] }), 'paste'),
    ).toEqual({
      claimed: false,
      imageCandidates: [],
      fileCandidates: [],
      rejected: [],
    });
  });

  // 【補足】選択順どおりに読み込まれること、そして作成した FileReader すべてについて
  // 完了（settled）のコールバックが呼ばれること（呼び出し側が読み込み中の Reader を中断・追跡するため）。
  // atob は base64 をデコードする関数で、読み込んだ中身が元の文字列と一致するかを確認している。
  it('reads supported files in selection order and reports lifecycle settlement', async () => {
    const first = new File(['first'], 'first.png', { type: 'image/png' });
    const second = new File(['second'], 'second.bmp', { type: 'image/x-bmp' });
    const extracted = extractFileTransfer(
      transfer({ files: [first, second], types: ['Files'] }),
      'drop',
    );
    const created: FileReader[] = [];
    const settled: FileReader[] = [];

    const result = await readImageTransfer(extracted.imageCandidates, {
      onReaderCreated: (reader) => created.push(reader),
      onReaderSettled: (reader) => settled.push(reader),
    });

    expect(result.rejected).toEqual([]);
    expect(result.accepted.map((image) => image.media_type)).toEqual([
      'image/png',
      'image/bmp',
    ]);
    expect(result.accepted.map((image) => atob(image.data))).toEqual([
      'first',
      'second',
    ]);
    expect(created).toHaveLength(2);
    expect(new Set(settled)).toEqual(new Set(created));
  });

  // 【補足】10 枚まとめて渡しても、同時に動く FileReader は最大 4 個に制限されること
  // （大量のファイルを一度に読み込んでメモリを圧迫しないため）。作成時 +1・完了時 -1 で同時数の最大値を測る。
  it('limits concurrent file readers', async () => {
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        new File([`image-${index}`], `${index}.png`, { type: 'image/png' }),
    );
    const extracted = extractFileTransfer(
      transfer({ files, types: ['Files'] }),
      'drop',
    );
    let activeReaders = 0;
    let maxActiveReaders = 0;

    const result = await readImageTransfer(extracted.imageCandidates, {
      onReaderCreated: () => {
        activeReaders += 1;
        maxActiveReaders = Math.max(maxActiveReaders, activeReaders);
      },
      onReaderSettled: () => {
        activeReaders -= 1;
      },
    });

    expect(result.accepted).toHaveLength(10);
    expect(maxActiveReaders).toBe(4);
  });

  // 【補足】サイズ上限（maxBytes）は 1 枚ごとに適用され、まとめての合計予算ではない。
  // 次のテストと対で、「超えた 1 枚だけ拒否」「合計が上限を超えても各々が上限内なら全部受理」を確認する。
  it('applies the size limit to each image independently', async () => {
    const files = [
      new File(['one'], 'one.png', { type: 'image/png' }),
      new File(['toolarge'], 'two.png', { type: 'image/png' }),
    ];
    const extracted = extractFileTransfer(
      transfer({ files, types: ['Files'] }),
      'drop',
    );

    const result = await readImageTransfer(extracted.imageCandidates, {
      maxBytes: 4,
    });

    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toEqual([{ name: 'two.png', reason: 'too-large' }]);
  });

  it('does not share one image size budget across a batch', async () => {
    const files = [
      new File(['one'], 'one.png', { type: 'image/png' }),
      new File(['two'], 'two.png', { type: 'image/png' }),
    ];
    const extracted = extractFileTransfer(
      transfer({ files, types: ['Files'] }),
      'drop',
    );

    const result = await readImageTransfer(extracted.imageCandidates, {
      maxBytes: 4,
    });

    expect(result.accepted).toHaveLength(2);
    expect(result.rejected).toEqual([]);
  });
});

// 【補足】画像以外のファイル（テキスト・バイナリ）の取り込みに関するテスト群。
describe('text file ingestion', () => {
  // 【補足】テキストとして扱える MIME の正規化。PDF・zip・画像は undefined（テキストではない）。
  it.each([
    ['text/plain', 'app.bin', 'text/plain'],
    ['text/markdown', 'README.md', 'text/markdown'],
    ['application/json', 'data.bin', 'application/json'],
    ['application/yaml', 'cfg.bin', 'application/yaml'],
    ['', 'app.LOG', 'text/plain'],
    ['application/octet-stream', 'notes.md', 'text/plain'],
    ['application/octet-stream', 'script.sh', 'text/plain'],
    ['application/pdf', 'doc.pdf', undefined],
    ['', 'archive.zip', undefined],
    ['image/png', 'photo.png', undefined],
  ])('normalizes %s and %s to %s', (type, name, expected) => {
    expect(normalizeTextMediaType(type, name)).toBe(expected);
  });

  // 【補足】OS が拡張子から誤った MIME を付ける典型例: .ts（TypeScript）を MPEG-2 動画、
  // .csv を Excel と申告する。拡張子の許可リストにあるものは MIME より拡張子を優先して text/plain にする。
  it.each([
    ['video/mp2t', 'foo.ts'],
    ['video/mp2t', 'clip.mts'],
    ['application/vnd.ms-excel', 'data.csv'],
    ['application/vnd.ms-excel', 'data.tsv'],
    ['application/octet-stream', 'notes.json'],
  ])(
    'extension allowlist wins over conflicting MIME %s for %s',
    (type, name) => {
      expect(normalizeTextMediaType(type, name)).toBe('text/plain');
    },
  );

  // 【補足】拡張子のない定番テキストファイル名も既知の名前としてテキスト扱いにする。
  it.each(['Dockerfile', 'Makefile', 'LICENSE', 'Gemfile', 'Procfile'])(
    'accepts extensionless plain-text name %s',
    (name) => {
      expect(normalizeTextMediaType('', name)).toBe('text/plain');
      expect(normalizeTextMediaType('application/octet-stream', name)).toBe(
        'text/plain',
      );
    },
  );

  it('still rejects conflicting MIME for unlisted extensions', () => {
    expect(
      normalizeTextMediaType('application/pdf', 'doc.pdf'),
    ).toBeUndefined();
    expect(normalizeTextMediaType('image/gif', 'anim.gif')).toBeUndefined();
  });

  // 【補足】画像は imageCandidates、それ以外（ログ・zip も含む全ファイル）は fileCandidates に振り分ける。
  it('classifies images separately and accepts every other file', () => {
    const image = new File(['png'], 'photo.png', { type: 'image/png' });
    const log = new File(['log'], 'app.log', { type: '' });
    const zip = new File(['zip'], 'archive.zip', { type: 'application/zip' });
    const result = extractFileTransfer(
      transfer({ files: [image, log, zip], types: ['Files'] }),
      'drop',
    );

    expect(result.claimed).toBe(true);
    expect(result.imageCandidates.map((c) => c.file.name)).toEqual([
      'photo.png',
    ]);
    expect(result.fileCandidates.map((c) => c.file.name)).toEqual([
      'app.log',
      'archive.zip',
    ]);
    expect(result.rejected).toEqual([]);
  });

  it('claims a text file paste', () => {
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const result = extractFileTransfer(
      transfer({ files: [file], types: ['Files'] }),
      'paste',
    );

    expect(result.claimed).toBe(true);
    expect(result.fileCandidates).toHaveLength(1);
  });

  // 【補足】ファイル添付は中身を読み替えず、File オブジェクトそのもの（data: file）とサイズを保持する。
  it('keeps original file bytes and size', async () => {
    const file = new File(['line1\nline2'], 'app.log', { type: 'text/plain' });
    const extracted = extractFileTransfer(
      transfer({ files: [file], types: ['Files'] }),
      'drop',
    );

    const result = await readFileTransfer(extracted.fileCandidates);

    expect(result.rejected).toEqual([]);
    expect(result.accepted).toEqual([
      {
        name: 'app.log',
        media_type: 'text/plain',
        data: file,
        size: file.size,
      },
    ]);
  });

  // 【補足】text/plain と申告されたバイナリ（NUL バイトを含む）でも、文字列にデコードせずそのまま送る
  // （デコードすると壊れたバイト列が置換文字に化けてデータが失われるため）。
  it('keeps binary files without decoding them as text', async () => {
    const binary = new File([new Uint8Array([0x89, 0x00, 0x50])], 'fake.log', {
      type: 'text/plain',
    });
    const extracted = extractFileTransfer(
      transfer({ files: [binary], types: ['Files'] }),
      'drop',
    );

    const result = await readFileTransfer(extracted.fileCandidates);

    expect(result.accepted).toEqual([
      {
        name: 'fake.log',
        media_type: 'text/plain',
        data: binary,
        size: binary.size,
      },
    ]);
    expect(result.rejected).toEqual([]);
  });

  // 【補足】中身は画像でないのに名前が .png のファイルは、".file" を付け足して画像と誤認されないようにする
  // （デーモンやモデル側が拡張子で画像として扱おうとして失敗するのを防ぐ）。
  it('avoids image extensions for files with non-image content types', async () => {
    const file = new File(['not an image'], 'notes.png', {
      type: 'text/plain',
    });
    const extracted = extractFileTransfer(
      transfer({ files: [file], types: ['Files'] }),
      'drop',
    );

    const result = await readFileTransfer(extracted.fileCandidates);

    expect(result.accepted[0]?.name).toBe('notes.png.file');
  });

  // 【補足】紛らわしい名前の追加ケース: 末尾ドット付き、長すぎて .file を足すと 255 バイトを超える名前、
  // 未対応の画像形式（APNG）。いずれも .file で終わり、255 バイト以内に収まり、MIME は元のまま保持される。
  it.each([
    ['notes.png.', 'application/pdf'],
    [`${'a'.repeat(250)}.png`, 'application/pdf'],
    ['anim.png', 'image/apng'],
  ])('shields misleading image name %s with MIME %s', async (name, type) => {
    const file = new File(['data'], name, { type });
    const extracted = extractFileTransfer(
      transfer({ files: [file], types: ['Files'] }),
      'drop',
    );

    const result = await readFileTransfer(extracted.fileCandidates);

    expect(result.accepted[0]?.name.endsWith('.file')).toBe(true);
    expect(
      new TextEncoder().encode(result.accepted[0]?.name).byteLength,
    ).toBeLessThanOrEqual(255);
    expect(result.accepted[0]?.media_type).toBe(type);
  });

  // 【補足】非標準の image/jpg は正式な image/jpeg に直してから送る。'anBlZw==' は "jpeg" の base64。
  it('normalizes image/jpg before reading an image', async () => {
    const file = new File(['jpeg'], 'photo.jpg', { type: 'image/jpg' });
    const extracted = extractFileTransfer(
      transfer({ files: [file], types: ['Files'] }),
      'drop',
    );

    const result = await readImageTransfer(extracted.imageCandidates);

    expect(result.accepted).toEqual([
      { data: 'anBlZw==', media_type: 'image/jpeg' },
    ]);
  });

  it('applies the size limit to each text file independently', async () => {
    const files = [
      new File(['one'], 'one.log', { type: 'text/plain' }),
      new File(['four'], 'two.log', { type: 'text/plain' }),
    ];
    const extracted = extractFileTransfer(
      transfer({ files, types: ['Files'] }),
      'drop',
    );

    const result = await readFileTransfer(extracted.fileCandidates, {
      maxBytes: 3,
    });

    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toEqual([{ name: 'two.log', reason: 'too-large' }]);
  });

  // 【補足】画像とファイルのサイズ上限はそれぞれ別に指定・適用される。
  it('keeps image and text budgets independent', async () => {
    const image = new File(['png'], 'photo.png', { type: 'image/png' });
    const log = new File(['log'], 'app.log', { type: 'text/plain' });
    const extracted = extractFileTransfer(
      transfer({ files: [image, log], types: ['Files'] }),
      'drop',
    );

    const imageResult = await readImageTransfer(extracted.imageCandidates, {
      maxBytes: 4,
    });
    const fileResult = await readFileTransfer(extracted.fileCandidates, {
      maxBytes: 3,
    });

    expect(imageResult.accepted).toHaveLength(1);
    expect(fileResult.accepted).toHaveLength(1);
  });
});

// 【補足】添付名の無害化（sanitize）と重複回避。添付名はデーモン側でファイル名として使われるため、
// パストラバーサル（../ でディレクトリ外に書く攻撃）や表示偽装を防ぎ、OS で使えない名前も直す。
describe('attachment naming', () => {
  // 【補足】括弧・カンマ・絵文字など表示用の文字は残し、パス部分（../）や改行などの制御文字、
  // 片割れのサロゲート（\ud800）は取り除く。
  it('keeps display characters and strips paths and controls', () => {
    expect(sanitizeAttachmentName('my log(1).log')).toBe('my log(1).log');
    expect(sanitizeAttachmentName('a,b;c.txt')).toBe('a,b;c.txt');
    expect(sanitizeAttachmentName('../weird\nname.log')).toBe('weirdname.log');
    expect(sanitizeAttachmentName('budget 🚀 report.png')).toBe(
      'budget 🚀 report.png',
    );
    expect(sanitizeAttachmentName('bad\ud800name.txt')).toBe('badname.txt');
  });

  it('falls back for names that sanitize to nothing', () => {
    expect(sanitizeAttachmentName('')).toBe('attachment');
    expect(sanitizeAttachmentName('   ')).toBe('attachment');
  });

  // 【補足】U+202E（右から左への上書き）などの双方向制御文字やゼロ幅文字は、
  // "app‮gol.exe" のように拡張子を偽装する手口に使われるため除去する。
  it('strips invisible bidi and zero-width format characters', () => {
    expect(sanitizeAttachmentName('app\u202e.log')).toBe('app.log');
    expect(sanitizeAttachmentName('sec\u200bret.log')).toBe('secret.log');
    expect(sanitizeAttachmentName('a\u2066b\u2069.log')).toBe('ab.log');
  });

  // 【補足】デーモンが拒否する名前を直す: '?' 等の禁止文字は '_' に、末尾のドット・空白は削除、
  // Windows の予約名（CON など）には '_' を前置、UTF-8 で 255 バイトを超える名前は切り詰める。
  it('normalizes names rejected by the daemon', () => {
    expect(sanitizeAttachmentName('report?.txt. ')).toBe('report_.txt');
    expect(sanitizeAttachmentName('CON.txt')).toBe('_CON.txt');
    expect(
      new TextEncoder().encode(sanitizeAttachmentName('一'.repeat(100)))
        .byteLength,
    ).toBeLessThanOrEqual(255);
  });

  it('dedupes against taken names with a numeric suffix', () => {
    const taken = new Set(['app.log', 'app (1).log']);
    expect(dedupeAttachmentName('app.log', taken)).toBe('app (2).log');
    expect(dedupeAttachmentName('other.log', taken)).toBe('other.log');
  });

  // 【補足】" (1)" を付け足しても 255 バイト上限を超えないよう、本体部分を削って調整すること
  // （漢字は 1 文字 3 バイトなので 83 文字 + ".txt" は上限ぎりぎり）。
  it('keeps deduplicated names within the daemon byte limit', () => {
    const name = `${'一'.repeat(83)}.txt`;
    const candidate = dedupeAttachmentName(name, new Set([name]));

    expect(candidate).toMatch(/ \(1\)\.txt$/);
    expect(new TextEncoder().encode(candidate).byteLength).toBeLessThanOrEqual(
      255,
    );
  });
});
