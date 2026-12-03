/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import {
  useComposerCore,
  type UseComposerCoreReturn,
  type UseComposerCoreOptions,
  type ComposerSubmitCommit,
} from './useComposerCore';

// 【補足】このファイルの役割: 入力欄のコアフック useComposerCore（./useComposerCore.ts）で、
// 空の入力欄で Backspace / Delete を押したときの「添付（画像・ファイル・折りたたまれた長文）とタグの削除」挙動を
// 検証する回帰テスト（issue #10794）。主な観点:
// - 1 回のキー押下で消えるのは末尾の 1 件だけ。キーを押しっぱなし（repeat=true）にしても次の添付は消えない
//   （テキストを消していた勢いで、誤って添付まで連続削除しないように）
// - 送信を保留（onSubmit が false を返し後で commit）している間に添付を消したら、その下書きはもう
//   「送信した下書き」ではないので、commit で入力欄をクリアしない（後から足した編集を失わない）
// - 削除順はタグ → ファイル → 画像。削除不可（removable: false）のタグは残す
//
// 【補足】テスト間で共有する描画先・React ルート・最新のフック戻り値（latest）。
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// 【補足】useComposerCore を呼ぶだけの最小コンポーネント。毎レンダリングで戻り値を latest に入れ、
// テストから直接フックの状態（pastedImages, composerTags など）や操作（submitText など）にアクセスする。
// containerRef の div に CodeMirror エディタがマウントされる。
function Harness({
  onSubmit,
}: {
  onSubmit?: UseComposerCoreOptions['onSubmit'];
}) {
  const composer = useComposerCore({
    onSubmit: onSubmit ?? vi.fn(),
    commands: [],
    editorTheme: {},
  });
  latest = composer;
  return (
    <div data-web-shell-composer-surface {...composer.imageTransferHandlers}>
      <div ref={composer.containerRef} />
    </div>
  );
}

// 【補足】Harness を I18nProvider（多言語化）で包んで描画する。onSubmit を渡せば送信時の挙動を差し替えられる。
async function mount(onSubmit?: UseComposerCoreOptions['onSubmit']) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <Harness onSubmit={onSubmit} />
      </I18nProvider>,
    );
  });
}

// 【補足】各テスト後にアンマウントし、下書きが保存される localStorage とモックを初期化する。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  latest = null;
  localStorage.clear();
  vi.restoreAllMocks();
});

// 【補足】画像の貼り付けを再現するヘルパー:
//   1. FileReader.readAsDataURL を監視し、各読込の完了（loadend）を待てる Promise を集める（本物の読込は実行する）
//   2. clipboardData を持つ paste イベントを手作りし、エディタ（.cm-content）に発火する
//   3. act の中で全読込の完了と次のタスク（setTimeout 0）まで待ち、取り込みを確定させる
// 最後に取り込み待ちが 0 件、画像が貼り付けた枚数ぶん入っていることを確認する。
async function pasteImages(images: File[]) {
  const reads: Promise<void>[] = [];
  const readAsDataURL = FileReader.prototype.readAsDataURL;
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
    this: FileReader,
    blob: Blob,
  ) {
    reads.push(
      new Promise((resolve) => {
        this.addEventListener('loadend', () => resolve(), { once: true });
      }),
    );
    readAsDataURL.call(this, blob);
  });
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: {
      files: images,
      items: images.map((image) => ({
        kind: 'file',
        type: 'image/png',
        getAsFile: () => image,
      })),
      types: ['Files'],
      getData: () => '',
    },
  });
  await act(async () => {
    container!.querySelector('.cm-content')!.dispatchEvent(paste);
    // Ingestion queues reads asynchronously. Keep their real events inside act.
    // 取り込みは読込を非同期にキューへ積む。その本物のイベントを act の中で処理させる。
    await vi.waitFor(() => expect(reads).toHaveLength(images.length));
    await Promise.all(reads);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(latest!.pendingImageBatchCount).toBe(0);
  expect(latest!.pastedImages).toHaveLength(images.length);
}

// 【補足】エディタにフォーカスして keydown を発火する。repeat=true は「キーを押しっぱなしにしたときの自動リピート」を表す。
function pressKey(key: string, repeat = false) {
  act(() => {
    latest!.viewRef.current!.focus();
    container!.querySelector('.cm-content')!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        code: key,
        repeat,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

describe('useComposerCore issue #10794 attachment deletion', () => {
  // 【補足】タグ 2 個＋画像 1 枚の状態で、1 回目の押下でタグ 1 個が消え、押しっぱなし（repeat）では
  // 残りのタグは消えない。改めて押すと 2 個目のタグが消え、画像はまだ残る（削除はタグが先）。
  it.each(['Backspace', 'Delete'])(
    'preserves remaining staged tags during repeated %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      act(() =>
        latest!.addTags([
          { id: 'first', value: 'first' },
          { id: 'second', value: 'second' },
        ]),
      );
      pressKey(key);
      expect(latest!.composerTags).toHaveLength(1);
      const remainingTag = latest!.composerTags[0];
      pressKey(key, true);
      expect(latest!.composerTags).toEqual([remainingTag]);
      expect(latest!.pastedImages).toHaveLength(1);
      pressKey(key);
      expect(latest!.composerTags).toEqual([]);
      expect(latest!.pastedImages).toHaveLength(1);
    },
  );

  // 【補足】保留中の送信と添付削除の組み合わせ。onSubmit は送信を受け付けた後の確定関数（accepted = commit）と、
  // 「今の下書きが送信時のままか」を返す isCurrentDraft を受け取り、false を返して確定を保留する。
  // 画像を 1 枚消すと isCurrentDraft は false になる。その後の追加編集（なし／ファイル追加／テキスト入力）の有無で:
  // - 追加編集なし: commit で残りの添付もクリアされる
  // - 追加編集あり: commit しても入力欄を消さず、後から入れた内容を保持する
  // テンプレートリテラルと %s を組み合わせ、3×2 通りのテスト名を生成している。
  for (const laterEdit of ['none', 'file', 'text'] as const) {
    it.each(['Backspace', 'Delete'])(
      `commits a deferred submission after image removal with ${laterEdit} later edit and %s`,
      async (key) => {
        let commit!: ComposerSubmitCommit;
        let isCurrentDraft!: () => boolean;
        const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
          (_text, _images, _files, accepted, metadata) => {
            commit = accepted!;
            isCurrentDraft = metadata!.isCurrentDraft!;
            return false;
          },
        );
        await mount(onSubmit);
        await pasteImages([
          new File(['first'], 'first.png', { type: 'image/png' }),
          new File(['second'], 'second.png', { type: 'image/png' }),
        ]);
        act(() => latest!.submitText());
        expect(onSubmit).toHaveBeenCalledOnce();
        expect(commit).toBeTypeOf('function');
        expect(latest!.pastedImages).toHaveLength(2);
        expect(isCurrentDraft()).toBe(true);
        pressKey(key);
        expect(latest!.pastedImages).toHaveLength(1);
        expect(isCurrentDraft()).toBe(false);
        if (laterEdit === 'file') {
          await act(async () => {
            expect(
              latest!.ingestFiles([
                new File(['new draft'], 'new.txt', { type: 'text/plain' }),
              ]),
            ).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          expect(latest!.pastedFiles).toHaveLength(1);
        } else if (laterEdit === 'text') {
          act(() => latest!.handle.setText('new draft'));
        }
        act(() => commit());
        if (laterEdit === 'none') {
          expect(latest!.pastedImages).toEqual([]);
          expect(latest!.pastedFiles).toEqual([]);
        } else {
          expect(latest!.pastedImages).toHaveLength(1);
          if (laterEdit === 'file') expect(latest!.pastedFiles).toHaveLength(1);
          if (laterEdit === 'text') expect(latest!.getText()).toBe('new draft');
        }
      },
    );
  }

  // 【補足】ファイル（テキスト添付）の場合も、削除後に追加編集が無ければ commit で残りがクリアされる。
  it.each(['Backspace', 'Delete'])(
    'clears remaining files when a deferred submission commits after %s',
    async (key) => {
      let commit!: ComposerSubmitCommit;
      let isCurrentDraft!: () => boolean;
      await mount((_text, _images, _files, accepted, metadata) => {
        commit = accepted!;
        isCurrentDraft = metadata!.isCurrentDraft!;
        return false;
      });
      await act(async () => {
        expect(
          latest!.ingestFiles([
            new File(['first'], 'first.txt', { type: 'text/plain' }),
            new File(['second'], 'second.txt', { type: 'text/plain' }),
          ]),
        ).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(latest!.pastedFiles).toHaveLength(2);
      act(() => latest!.submitText());
      expect(isCurrentDraft()).toBe(true);
      pressKey(key);
      expect(latest!.pastedFiles).toHaveLength(1);
      expect(isCurrentDraft()).toBe(false);
      act(() => commit());
      expect(latest!.pastedFiles).toEqual([]);
    },
  );

  // 【補足】画像・ファイル・折りたたまれた長文（200 行の貼り付けはファイル扱いの添付になる）のそれぞれで、
  // 1 回目の押下で末尾 1 件だけが消え、押しっぱなし（repeat）を何回続けても残りは消えないことを確認する。
  for (const kind of ['images', 'files', 'folded text'] as const) {
    it.each(['Backspace', 'Delete'])(
      `preserves remaining ${kind} during key repeat with %s`,
      async (key) => {
        await mount();
        if (kind === 'images') {
          await pasteImages([
            new File(['first'], 'first.png', { type: 'image/png' }),
            new File(['second'], 'second.png', { type: 'image/png' }),
          ]);
        } else if (kind === 'files') {
          await act(async () => {
            expect(
              latest!.ingestFiles([
                new File(['first'], 'first.txt', { type: 'text/plain' }),
                new File(['second'], 'second.txt', { type: 'text/plain' }),
              ]),
            ).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
        } else {
          for (const text of ['first\n'.repeat(200), 'second\n'.repeat(200)]) {
            const paste = new Event('paste', {
              bubbles: true,
              cancelable: true,
            });
            Object.defineProperty(paste, 'clipboardData', {
              value: {
                files: [],
                items: [],
                types: ['text/plain'],
                getData: () => text,
              },
            });
            await act(async () => {
              container!.querySelector('.cm-content')!.dispatchEvent(paste);
            });
          }
        }
        const attachments = () =>
          kind === 'images' ? latest!.pastedImages : latest!.pastedFiles;
        expect(latest!.getText()).toBe('');
        expect(attachments()).toHaveLength(2);
        const first = attachments()[0];
        pressKey(key);
        expect(attachments()).toEqual([first]);
        pressKey(key, true);
        pressKey(key, true);
        expect(attachments()).toEqual([first]);
        pressKey(key);
        expect(attachments()).toEqual([]);
      },
    );
  }

  // 【補足】テキストを消している途中のキー押しっぱなしで、テキストが空になった直後に画像まで消さない。
  // 新しい押下（repeat=false）でのみ画像を消す。Backspace はカーソルを末尾、Delete は先頭に置いて 'x' を消す。
  it.each(['Backspace', 'Delete'])(
    'preserves an image when held %s finishes deleting the text',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      act(() => {
        latest!.handle.setText('x');
        latest!.viewRef.current!.dispatch({
          selection: { anchor: key === 'Backspace' ? 1 : 0 },
        });
      });
      pressKey(key);
      expect(latest!.getText()).toBe('');
      pressKey(key, true);
      expect(latest!.pastedImages).toHaveLength(1);
      pressKey(key);
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  // 【補足】削除可能なタグがあれば、画像より先にタグを消す。
  it.each(['Backspace', 'Delete'])(
    'removes a removable tag before an image with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      act(() => latest!.addTags([{ id: 'orders', value: 'orders' }]));
      pressKey(key);
      expect(latest!.composerTags).toEqual([]);
      expect(latest!.pastedImages).toHaveLength(1);
      pressKey(key);
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  // 【補足】削除不可（removable: false）のタグは飛ばして画像を消す。
  it.each(['Backspace', 'Delete'])(
    'preserves non-removable tags while deleting an image with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      act(() =>
        latest!.addTags([{ id: 'fixed', value: 'fixed', removable: false }]),
      );
      pressKey(key);
      expect(latest!.composerTags).toHaveLength(1);
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  // 【補足】2 枚目の画像の読込を途中で止めた（resumeRead を呼ぶまで実際の読込をしない）状態でキーを押しても、
  // 取り込み済みの 1 枚目は消さない（読込中の分は対象外）。読込完了後の押下で、後から入った 2 枚目が消える。
  it.each(['Backspace', 'Delete'])(
    'preserves committed images during an in-flight paste with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['first'], 'first.png', { type: 'image/png' }),
      ]);
      const first = latest!.pastedImages[0];
      vi.restoreAllMocks();
      const readAsDataURL = FileReader.prototype.readAsDataURL;
      let resumeRead: (() => void) | undefined;
      let readSettled!: Promise<void>;
      vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(
        function (this: FileReader, blob: Blob) {
          readSettled = new Promise((resolve) =>
            this.addEventListener('loadend', () => resolve(), { once: true }),
          );
          resumeRead = () => readAsDataURL.call(this, blob);
        },
      );
      await act(async () => {
        expect(
          latest!.ingestFiles([
            new File(['second'], 'second.png', { type: 'image/png' }),
          ]),
        ).toBe(true);
        await vi.waitFor(() => expect(resumeRead).toBeDefined());
      });
      expect(latest!.pendingImageBatchCount).toBe(1);
      pressKey(key);
      expect(latest!.pastedImages).toEqual([first]);
      await act(async () => {
        resumeRead!();
        await readSettled;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(latest!.pendingImageBatchCount).toBe(0);
      expect(latest!.pastedImages).toHaveLength(2);
      pressKey(key);
      expect(latest!.pastedImages).toEqual([first]);
    },
  );

  // 【補足】基本ケース: 空の入力欄でキーを押すと貼り付けた画像が消える。
  it.each(['Backspace', 'Delete'])(
    'removes a pasted image from an empty composer with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      expect(latest!.getText()).toBe('');
      pressKey(key);
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  // 【補足】複数の画像は末尾から 1 枚ずつ消える。
  it.each(['Backspace', 'Delete'])(
    'removes only the last image with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['first'], 'first.png', { type: 'image/png' }),
        new File(['second'], 'second.png', { type: 'image/png' }),
      ]);
      const first = latest!.pastedImages[0];
      pressKey(key);
      expect(latest!.pastedImages).toEqual([first]);
      pressKey(key);
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  // 【補足】テキストがある間は、キーはテキスト編集に使われ、画像は消さない（カーソルが先頭でも）。
  it.each(['Backspace', 'Delete'])(
    'preserves images when text exists with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      act(() => {
        latest!.handle.setText('hello');
        latest!.viewRef.current!.dispatch({ selection: { anchor: 0 } });
      });
      pressKey(key);
      expect(latest!.pastedImages).toHaveLength(1);
    },
  );

  // 【補足】ファイルと画像がある場合は、ファイルが先（末尾のファイルから）に消え、画像は最後まで残る。
  it.each(['Backspace', 'Delete'])(
    'removes the last file before an image with %s',
    async (key) => {
      await mount();
      await pasteImages([
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ]);
      act(() => {
        expect(
          latest!.ingestFiles([
            new File(['first'], 'first.txt', { type: 'text/plain' }),
            new File(['second'], 'second.txt', { type: 'text/plain' }),
          ]),
        ).toBe(true);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(latest!.pastedFiles).toHaveLength(2);
      pressKey(key);
      expect(latest!.pastedFiles.map((file) => file.name)).toEqual([
        'first.txt',
      ]);
      expect(latest!.pastedImages).toHaveLength(1);
      pressKey(key);
      expect(latest!.pastedFiles).toEqual([]);
      expect(latest!.pastedImages).toHaveLength(1);
    },
  );
});
