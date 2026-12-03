import { describe, expect, it, vi } from 'vitest';
import {
  encodeManagedInput,
  isManagedInput,
  restoreManagedAttachments,
} from './managed-input';
import type { EditorHandle } from '../../hooks/useComposerCore';

// 【補足】このファイルの役割: チャット入力欄のテキスト・添付ファイル・画像を、マネージドエージェント API の
// 入力ブロック（input_text / input_file / input_image）へ変換する encodeManagedInput()、
// 保存済み入力を検証する isManagedInput()、添付をエディタへ戻す restoreManagedAttachments()
// （managed-input.ts。use-managed-chat-controller.ts / ManagedSessionsPage.tsx から利用）を検証する。
// 送信待ちの入力はリロード復元のため保存されるので、復元時も新規入力と同じ厳しさで検証する必要がある。

describe('Managed composer input snapshots', () => {
  // 【補足】JPEG / GIF（87a・89a）/ WebP の正しいマジックバイト（ファイル先頭の識別バイト列）を持つ画像が、
  // バイト列を変えずに input_image へ変換され、JSON 往復後も検証を通ることを検証する。
  // 非標準の 'image/jpg' は送信時に 'image/jpeg' へ正規化されるが、保存済みの 'image/jpg' も受理する。
  // btoa は文字列を Base64 にする関数で、'\xff\xd8\xff' は JPEG の先頭バイト。
  it.each([
    ['image/jpeg', btoa('\xff\xd8\xff')],
    ['image/jpg', btoa('\xff\xd8\xff')],
    ['image/gif', 'R0lGODdhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs='],
    ['image/gif', 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'],
    ['image/webp', btoa('RIFF\0\0\0\0WEBP')],
  ])(
    'preserves %s image bytes in new and restored drafts',
    async (mime, data) => {
      const mimeType = mime === 'image/jpg' ? 'image/jpeg' : mime;
      const input = await encodeManagedInput('', [{ data, media_type: mime }]);
      expect(input).toEqual([
        { type: 'input_image', mime_type: mimeType, data },
      ]);
      expect(isManagedInput(JSON.parse(JSON.stringify(input)))).toBe(true);
      expect(
        isManagedInput([{ type: 'input_image', mime_type: mime, data }]),
      ).toBe(true);
    },
  );

  // 【補足】'image/jpg' で保存された画像をエディタへ戻すとき、正規の 'image/jpeg' として
  // restoreImages に渡すことを検証する。EditorHandle は全メソッドを vi.fn() にした偽物。
  it('restores a JPEG alias with its canonical display MIME', () => {
    const editor: EditorHandle = {
      clearText: vi.fn(),
      focus: vi.fn(),
      getText: vi.fn(() => ''),
      hasAttachments: vi.fn(() => false),
      hasInput: vi.fn(() => false),
      retryLast: vi.fn(),
      restoreImages: vi.fn(),
      restoreFiles: vi.fn(),
      insertText: vi.fn(),
      setText: vi.fn(),
      addTags: vi.fn(),
      removeTag: vi.fn(),
      clear: vi.fn(),
      submit: vi.fn(),
    };
    const data = btoa('\xff\xd8\xff');
    restoreManagedAttachments(editor, [
      { type: 'input_image', mime_type: 'image/jpg', data },
    ]);
    expect(editor.restoreImages).toHaveBeenCalledWith([
      { data, media_type: 'image/jpeg' },
    ]);
  });

  // 【補足】マジックバイトが MIME と合わない・壊れている（GIF88a、途中で切れたヘッダー、PNG を GIF と称する等）、
  // Base64 に改行が混じる、BMP / HEIC など非対応形式の画像は、検証でも変換でも拒否されることを検証する。
  it.each([
    ['image/gif', btoa('GIF88a')],
    ['image/gif', btoa('GIF89')],
    ['image/gif', btoa('GIF89\xe1')],
    ['image/gif', btoa('\x89PNG\r\n\x1a\n')],
    ['image/jpg', btoa('GIF89a')],
    ['image/gif', 'R0lGODlh\n'],
    ['image/bmp', btoa('BM')],
    ['image/heic', btoa('heic')],
  ])('refuses invalid or unsupported %s image input', async (mime, data) => {
    expect(
      isManagedInput([{ type: 'input_image', mime_type: mime, data }]),
    ).toBe(false);
    await expect(
      encodeManagedInput('', [{ data, media_type: mime }]),
    ).rejects.toThrow();
  });

  // 【補足】Blob の添付ファイルは保存（永続化）前に UTF-8 テキストとして読み出して固定し、
  // 並び順はテキスト → ファイル → 画像になること、JSON 往復後も同一で検証を通ることを検証する。
  // arrayBuffer が 1 回だけ呼ばれる＝内容を一度だけ読んで凍結（freeze）していることの確認。
  it('freezes UTF-8 Blob contents with text and images before a request can be persisted', async () => {
    const arrayBuffer = vi.fn(
      async () => new TextEncoder().encode('你好\ncontents').buffer,
    );
    const png = btoa('\x89PNG\r\n\x1a\n');
    const input = await encodeManagedInput(
      'Review',
      [{ data: png, media_type: 'image/png' }],
      [
        {
          name: 'notes.md',
          media_type: 'text/markdown',
          data: { size: 16, arrayBuffer } as Blob,
        },
      ],
    );
    expect(input).toEqual([
      { type: 'input_text', text: 'Review' },
      {
        type: 'input_file',
        name: 'notes.md',
        mime_type: 'text/markdown',
        text: '你好\ncontents',
      },
      { type: 'input_image', mime_type: 'image/png', data: png },
    ]);
    const replay: unknown = JSON.parse(JSON.stringify(input));
    expect(isManagedInput(replay)).toBe(true);
    expect(replay).toEqual(input);
    expect(arrayBuffer).toHaveBeenCalledOnce();
  });

  // 【補足】テキスト無しでファイルだけの下書きも送れること（MIME 空なら application/octet-stream）、
  // そして復元された保存データでも、PDF・未知のキー（data）・Base64 でない画像データは拒否されることを検証する。
  it('accepts a file-only draft and validates restored snapshots as strictly as fresh input', async () => {
    expect(
      await encodeManagedInput(
        '',
        [],
        [{ name: 'script.ts', media_type: '', text: 'const x = 1;' }],
      ),
    ).toEqual([
      {
        type: 'input_file',
        name: 'script.ts',
        mime_type: 'application/octet-stream',
        text: 'const x = 1;',
      },
    ]);
    expect(
      isManagedInput([
        {
          type: 'input_file',
          name: 'secret.pdf',
          mime_type: 'application/pdf',
          text: '%PDF',
        },
      ]),
    ).toBe(false);
    expect(
      isManagedInput([
        { type: 'input_text', text: 'hello', data: 'discarded' },
      ]),
    ).toBe(false);
    expect(
      isManagedInput([
        { type: 'input_image', mime_type: 'image/png', data: 'not-base64' },
      ]),
    ).toBe(false);
  });

  // 【補足】バイナリ（PDF）・空ファイル・パスを含む名前（../a.txt）・不正な UTF-8 バイト列・
  // 合計 8 MiB 超過は、途中までの要求を作らず例外で拒否されることを検証する。
  it('refuses binary, malformed UTF-8, empty and oversized files without a partial request', async () => {
    await expect(
      encodeManagedInput(
        '',
        [],
        [{ name: 'a.pdf', media_type: 'application/pdf', text: 'file' }],
      ),
    ).rejects.toThrow('UTF-8');
    await expect(
      encodeManagedInput(
        '',
        [],
        [{ name: 'a.txt', media_type: 'text/plain', text: '' }],
      ),
    ).rejects.toThrow();
    await expect(
      encodeManagedInput(
        '',
        [],
        [{ name: '../a.txt', media_type: 'text/plain', text: 'x' }],
      ),
    ).rejects.toThrow();
    await expect(
      encodeManagedInput(
        '',
        [],
        [
          {
            name: 'a.txt',
            media_type: 'text/plain',
            data: {
              size: 2,
              arrayBuffer: async () => new Uint8Array([255, 255]).buffer,
            } as Blob,
          },
        ],
      ),
    ).rejects.toThrow('not valid UTF-8');
    await expect(
      encodeManagedInput(
        'x'.repeat(8 * 1024 * 1024 - 1000),
        [],
        [{ name: 'a.txt', media_type: 'text/plain', text: 'x'.repeat(1000) }],
      ),
    ).rejects.toThrow('8 MiB');
  });
});
