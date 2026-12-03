/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pathToFileURL } from 'node:url';

// 【補足】このファイルの役割: SessionMessageHandler（handlers/SessionMessageHandler.ts）の単体テスト。
// SessionMessageHandler は Webview（チャット画面）からの会話・セッション系メッセージを処理する中心的なハンドラーで、
// MessageRouter.ts に登録される。主な検証対象:
//   - 'sendMessage' / 'editMessage': 入力テキスト・添付ファイル・画像を ACP（Agent Client Protocol）の
//     プロンプトブロックに組み立て、QwenAgentManager.sendMessage() で Qwen CLI に送る流れ
//   - ユーザー発言を会話表示（transcript）へ即時に反映するエコー（user_message_chunk）
//   - ローカル会話 ID と ACP セッション ID の対応付け、セッション切替・新規作成時の境界通知
//   - '/export' コマンドの横取りとファイル書き出し、エラー時の通知、提供終了モデルの拒否
// 【補足】agentManager / conversationStore は、各テストで必要なメソッドだけを持つ小さなオブジェクトを作り
// `as never` で型チェックを外して渡している（本物は CLI 子プロセスやディスク上のストアを扱うため重い）。
//
// 【補足】ここで vi.hoisted() により作るモックの用途:
//   - mockProcessImageAttachments: 貼り付け画像を一時ファイルに保存し、プロンプト文字列を整形する処理の差し替え
//   - mockShowErrorMessage: VS Code のエラーダイアログ
//   - mockExportSessionToFile: '/export' の実ファイル書き出し
//   - mockReadFile / mockRealpath / mockStat: fs/promises（画像の読み戻し、ワークスペースパスの正規化、サイズ確認）
//   - mockExecuteCommand: VS Code コマンドの実行（新しいチャットタブを開く等）
const {
  mockProcessImageAttachments,
  mockShowErrorMessage,
  mockExportSessionToFile,
  mockReadFile,
  mockRealpath,
  mockStat,
} = vi.hoisted(() => ({
  mockProcessImageAttachments: vi.fn(),
  mockShowErrorMessage: vi.fn(),
  mockExportSessionToFile: vi.fn(),
  mockReadFile: vi.fn(),
  mockRealpath: vi.fn(),
  mockStat: vi.fn(),
}));
const { mockExecuteCommand } = vi.hoisted(() => ({
  mockExecuteCommand: vi.fn(),
}));

// 【補足】実装が `import { readFile } from 'fs/promises'`（名前付き）と `import fs from 'fs/promises'`（default）の
// どちらで読み込んでも同じモックが使われるよう、両方の形で公開している。
vi.mock('fs/promises', () => ({
  readFile: mockReadFile,
  realpath: mockRealpath,
  stat: mockStat,
  default: {
    readFile: mockReadFile,
    realpath: mockRealpath,
    stat: mockStat,
  },
}));

// 【補足】'vscode' の最小限のモック。ワークスペースは '/workspace' の 1 つ。
// Uri.file().toString() は本物に近い file:// URL（# を %23 にエンコード）を返し、エクスポート結果のリンク生成を検証できるようにする。
vi.mock('vscode', () => ({
  window: {
    showWarningMessage: vi.fn(),
    showErrorMessage: mockShowErrorMessage,
    showInformationMessage: vi.fn(),
  },
  commands: {
    executeCommand: mockExecuteCommand,
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
  },
  Uri: {
    file: (fsPath: string) => ({
      fsPath,
      toString: () =>
        `file://${encodeURI(fsPath.replace(/\\/g, '/')).replace(/#/g, '%23')}`,
    }),
  },
}));

// 【補足】pathToFileURL（ファイルパス → file:// URL 変換）を、OS に依存せず同じ結果になるよう調整する部分モック:
//   - Windows 以外で 'D:\…' のような Windows パスが来たら、Windows 形式として解釈させる
//   - Windows 上で '/workspace/…' のような POSIX パスが来たら、POSIX 形式として解釈させる（下の英語コメント参照）
// これにより、どの OS の CI でも期待する URL 文字列が一致する。
vi.mock('node:url', async () => {
  const actual = await vi.importActual<typeof import('node:url')>('node:url');
  return {
    ...actual,
    pathToFileURL: (filePath: string) => {
      if (process.platform !== 'win32' && /^[a-zA-Z]:\\/.test(filePath)) {
        return actual.pathToFileURL(filePath, { windows: true });
      }
      // The mirror case: fixtures spell workspace paths POSIX-style, and on
      // win32 the real pathToFileURL would drive-qualify them against the
      // process cwd (file:///C:/workspace/…). Parse them as POSIX so the
      // expected URLs read the same on every host.
      // 逆のケース: テストデータ（fixture）はワークスペースのパスを POSIX 形式で書いているが、win32 では
      // 本物の pathToFileURL がそれをプロセスのカレントディレクトリのドライブで補ってしまう（file:///C:/workspace/…）。
      // POSIX として解釈させることで、期待する URL がどのホストでも同じになるようにする。
      if (process.platform === 'win32' && filePath.startsWith('/')) {
        return actual.pathToFileURL(filePath, { windows: false });
      }
      return actual.pathToFileURL(filePath);
    },
  };
});

// 【補足】imageHandler は本物を使いつつ、processImageAttachments（画像添付の処理）だけを差し替える部分モック。
vi.mock('../utils/imageHandler.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/imageHandler.js')>();
  return {
    ...actual,
    processImageAttachments: mockProcessImageAttachments,
  };
});

// 【補足】sessionExportService のモック。parseExportSlashCommand は本物の簡易版で、
// '/export html' → 'html'、'/export md' → 'md'、引数なしの '/export' → エラー、それ以外 → null（通常のプロンプト）を返す。
vi.mock('../../services/sessionExportService.js', () => ({
  parseExportSlashCommand: (text: string) => {
    const trimmed = text.trim();
    if (trimmed === '/export html') {
      return 'html';
    }
    if (trimmed === '/export md') {
      return 'md';
    }
    if (trimmed === '/export') {
      throw new Error("Command '/export' requires a subcommand.");
    }
    return null;
  },
  exportSessionToFile: mockExportSessionToFile,
}));

import { SessionMessageHandler } from './SessionMessageHandler.js';
import { MAX_IMAGE_SIZE } from '../../utils/imageSupport.js';

// 【補足】各テスト前の既定値: 画像添付処理は「画像なし・空文字」、エクスポートは '/workspace/export.html' に成功、
// ファイルサイズは 3 バイト、realpath は入力をそのまま返す（シンボリックリンクなし）。
describe('SessionMessageHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: '',
      displayText: '',
      savedImageCount: 0,
      promptImages: [],
    });
    mockExportSessionToFile.mockResolvedValue({
      filename: 'export.html',
      uri: { fsPath: '/workspace/export.html' },
    });
    mockStat.mockResolvedValue({ size: 3 });
    mockRealpath.mockImplementation(async (value: string) => value);
  });

  // 【補足】'openNewChatTab' を受けたら、現在選択中のモデル ID を initialModelId として
  // qwenCode.openNewChatTab コマンドに渡すことを検証する。新しいタブでも同じモデルで始められるようにするため。
  it('forwards the active model when opening a new chat tab', async () => {
    const handler = new SessionMessageHandler(
      {
        isConnected: true,
        currentSessionId: 'session-1',
      } as never,
      {} as never,
      null,
      vi.fn(),
    );

    await handler.handle({
      type: 'openNewChatTab',
      data: { modelId: 'glm-5' },
    });

    expect(mockExecuteCommand).toHaveBeenCalledWith('qwenCode.openNewChatTab', {
      initialModelId: 'glm-5',
    });
  });

  // 【補足】インライン添付ファイル（inlineFiles: Webview 上で直接添付されたテキスト）がある場合の検証:
  //   - CLI へ送るプロンプトには <attached_file> タグで中身を展開して付ける。ファイル名の & < は
  //     エンティティ（&amp; &lt;）にエスケープされ、タグ構造を壊せない
  //   - 一方、submittedPrompt（ユーザーが実際に入力した文）・会話ストアへの保存・タイトル更新には、
  //     展開前の元のテキストだけを使う（ファイル内容が履歴やタイトルに混ざらない＝"provenance" を保つ）
  // sendMessage と editMessage（メッセージ編集後の再送）の両方で同じ動作になることを it.each で確認する。
  it.each(['sendMessage', 'editMessage'])(
    'keeps original %s provenance before expanding inline files',
    async (type) => {
      mockProcessImageAttachments.mockImplementation(
        async (promptText: string) => ({
          formattedText: promptText,
          displayText: promptText,
          savedImageCount: 0,
          promptImages: [],
        }),
      );
      const agentManager = {
        isConnected: true,
        currentSessionId: 'session-1',
        sendMessage: vi.fn().mockResolvedValue(undefined),
      };
      const conversationStore = {
        createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
        getConversation: vi.fn().mockResolvedValue(null),
        addMessage: vi.fn(),
        renameConversationId: vi.fn().mockResolvedValue(true),
      };
      const sendToWebView = vi.fn();
      const handler = new SessionMessageHandler(
        agentManager as never,
        conversationStore as never,
        null,
        sendToWebView,
      );

      await handler.handle({
        type,
        data: {
          text: 'Please inspect this file',
          inlineFiles: [
            {
              name: 'notes&<.md',
              mediaType: 'text/markdown',
              text: '# private contents',
            },
          ],
        },
      });

      expect(agentManager.sendMessage).toHaveBeenCalledWith(
        [
          {
            type: 'text',
            text: 'Please inspect this file\n\n<attached_file name="notes&amp;&lt;.md" media_type="text/markdown">\n# private contents\n</attached_file>',
          },
        ],
        { submittedPrompt: 'Please inspect this file' },
      );
      expect(conversationStore.addMessage).toHaveBeenCalledWith(
        'conversation-1',
        expect.objectContaining({
          role: 'user',
          content: 'Please inspect this file',
        }),
      );
      expect(sendToWebView).toHaveBeenCalledWith({
        type: 'sessionTitleUpdated',
        data: {
          sessionId: 'conversation-1',
          title: 'Please inspect this file',
        },
      });
    },
  );

  // 【補足】入力テキストが空でもインライン添付ファイルがあれば送信すること（空のファイルでもタグだけは送る）。
  // 「空のプロンプトは送らない」ガードに誤って引っかからないことの確認。
  it('sends inline files when the user text is empty', async () => {
    mockProcessImageAttachments.mockImplementation(
      async (promptText: string) => ({
        formattedText: promptText,
        displayText: promptText,
        savedImageCount: 0,
        promptImages: [],
      }),
    );
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      vi.fn(),
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '',
        inlineFiles: [{ name: 'empty.txt', mediaType: 'text/plain', text: '' }],
      },
    });

    expect(agentManager.sendMessage).toHaveBeenCalledWith(
      [
        {
          type: 'text',
          text: '<attached_file name="empty.txt" media_type="text/plain">\n\n</attached_file>',
        },
      ],
      { submittedPrompt: '' },
    );
    expect(conversationStore.addMessage).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({ role: 'user', content: '' }),
    );
  });

  // 【補足】テキストが空で、貼り付け画像の保存（materialize: 一時ファイル化）がすべて失敗した場合
  // （processImageAttachments の既定値は savedImageCount: 0）は、会話を作らず・保存せず・空のプロンプトも送らず、
  // 'image' を含むエラーを Webview に返すことを検証する。中身のない送信で空の会話が履歴に残るのを防ぐ。
  it('does not create conversation state or send an empty prompt when all pasted images fail to materialize', async () => {
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conversation-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '',
        attachments: [
          {
            id: 'img-1',
            name: 'pasted.png',
            type: 'image/png',
            size: 3,
            data: 'data:image/png;base64,YWJj',
            timestamp: Date.now(),
          },
        ],
      },
    });

    expect(conversationStore.createConversation).not.toHaveBeenCalled();
    expect(conversationStore.addMessage).not.toHaveBeenCalled();
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
    expect(sendToWebView).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        data: expect.objectContaining({
          message: expect.stringContaining('image'),
        }),
      }),
    );
  });

  // 【補足】貼り付け画像がある場合、プロンプトのテキストには「@/tmp/clipboard/xxx.png」のような整形済みの参照を含めて送り、
  // さらに画像自体を resource_link ブロック（file:// URL で画像を指す ACP のコンテンツ）として添えることを検証する。
  // テキスト側に参照を残すのは、後でセッションを復元（restore）したときに、どの画像が貼られていたかを再構成できるようにするため。
  // submittedPrompt には整形前の入力文だけを渡す。
  it('sends formatted prompt text so session restore can reconstruct pasted images', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: '这是什么内容\n\n@/tmp/clipboard/clipboard-123.png',
      displayText: '这是什么内容\n\n@/tmp/clipboard/clipboard-123.png',
      savedImageCount: 1,
      promptImages: [
        {
          path: '/tmp/clipboard/clipboard-123.png',
          name: 'clipboard-123.png',
          mimeType: 'image/png',
        },
      ],
    });
    mockReadFile.mockResolvedValue(Buffer.from('abc'));

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '这是什么内容',
        attachments: [
          {
            id: 'img-1',
            name: 'clipboard-123.png',
            type: 'image/png',
            size: 3,
            data: 'data:image/png;base64,YWJj',
            timestamp: Date.now(),
          },
        ],
      },
    });

    expect(agentManager.sendMessage).toHaveBeenCalledWith(
      [
        {
          type: 'text',
          text: '这是什么内容\n\n@/tmp/clipboard/clipboard-123.png',
        },
        {
          type: 'resource_link',
          name: 'clipboard-123.png',
          mimeType: 'image/png',
          uri: pathToFileURL('/tmp/clipboard/clipboard-123.png').href,
        },
      ],
      { submittedPrompt: '这是什么内容' },
    );
  });

  // 【補足】ユーザーの入力を、Webview の会話表示（transcript）へ 'transcriptUpdate'（user_message_chunk）として
  // 即座にエコーすること、そしてそれが CLI へのプロンプト送信より前に行われることを検証する。
  // invocationCallOrder は vitest がモック呼び出しごとに振る全体通し番号で、異なるモック間の呼び出し順を比較できる。
  it('echoes the user prompt into the ACP transcript as a user_message_chunk', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'hello transcript',
      displayText: 'hello transcript',
      savedImageCount: 0,
      promptImages: [],
    });

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'hello transcript' },
    });

    // The direct stdio ACP channel never emits user_message_chunk for an
    // interactive prompt; the handler must synthesize it so the user's own
    // turn renders in the WebShell transcript timeline.
    // 標準入出力（stdio）で直接つながる ACP チャネルは、対話的なプロンプトに対して user_message_chunk を一切送ってこない。
    // そのためハンドラーが自前で合成し、ユーザー自身の発言が WebShell の会話タイムラインに表示されるようにする必要がある。
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'transcriptUpdate',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello transcript' },
        },
      },
    });
    // The echo must be posted before the prompt is dispatched so the user
    // block renders ahead of this turn's assistant frames.
    // エコーはプロンプトの送信前に投稿しなければならない。そうすることで、ユーザーの発言ブロックが
    // このターンのアシスタント応答より上に表示される。
    const echoCallIndex = sendToWebView.mock.calls.findIndex(
      (call) =>
        (call[0] as { type?: string } | undefined)?.type === 'transcriptUpdate',
    );
    expect(echoCallIndex).toBeGreaterThanOrEqual(0);
    expect(sendToWebView.mock.invocationCallOrder[echoCallIndex]).toBeLessThan(
      agentManager.sendMessage.mock.invocationCallOrder[0],
    );
  });

  // 【補足】添付画像も会話表示にエコーすること。CLI へは resource_link（ファイルへの参照）で送るが、
  // Webview はローカルファイルを直接読めないため、エコー側では画像ファイルを読み戻して base64 のインライン画像
  // （content.type: 'image'）として送る。テキストのエコーと同様、プロンプト送信より前に行われることも確認する。
  it('echoes attached prompt images into the transcript as inline image chunks', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'look at this\n\n@/tmp/clipboard/clipboard-1.png',
      displayText: 'look at this\n\n@/tmp/clipboard/clipboard-1.png',
      savedImageCount: 1,
      promptImages: [
        {
          path: '/tmp/clipboard/clipboard-1.png',
          name: 'pasted_image.png',
          mimeType: 'image/png',
        },
      ],
    });
    mockReadFile.mockResolvedValue(Buffer.from([1, 2, 3]));

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: 'look at this',
        attachments: [
          {
            id: 'img-1',
            name: 'pasted_image.png',
            type: 'image/png',
            size: 3,
            data: 'data:image/png;base64,AQID',
            timestamp: Date.now(),
          },
        ],
      },
    });

    // The prompt itself still carries the image as a resource_link block,
    // but the transcript echo must carry inline data the reducer can render.
    // プロンプト自体は引き続き画像を resource_link ブロックとして運ぶが、会話表示へのエコーは
    // reducer（表示状態を更新する関数）が描画できるインラインデータを運ばなければならない。
    expect(mockReadFile).toHaveBeenCalledWith('/tmp/clipboard/clipboard-1.png');
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'transcriptUpdate',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'look at this' },
        },
      },
    });
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'transcriptUpdate',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: Buffer.from([1, 2, 3]).toString('base64'),
            mimeType: 'image/png',
          },
        },
      },
    });
    // Image echoes land before the prompt is dispatched, mirroring the text
    // echo, so the user turn renders complete ahead of assistant frames.
    // 画像のエコーもテキストのエコーと同じくプロンプト送信前に届く。これでユーザーのターンが
    // アシスタントの応答より前に完全な形で表示される。
    const imageEchoCallIndex = sendToWebView.mock.calls.findIndex(
      (call) =>
        (
          (call[0] as { type?: string; data?: unknown } | undefined)?.data as
            | { update?: { content?: { type?: string } } }
            | undefined
        )?.update?.content?.type === 'image',
    );
    expect(imageEchoCallIndex).toBeGreaterThanOrEqual(0);
    expect(
      sendToWebView.mock.invocationCallOrder[imageEchoCallIndex],
    ).toBeLessThan(agentManager.sendMessage.mock.invocationCallOrder[0]);
  });

  // 【補足】エコー用に画像ファイルを読み戻せなかった（ENOENT 等）場合でも、画像のエコーを飛ばすだけで、
  // テキストのエコーとプロンプト送信は通常どおり行うことを検証する。表示用の付加処理の失敗で送信全体を止めないため。
  it('keeps the send flowing when a prompt image cannot be read back for the echo', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'look at this\n\n@/tmp/clipboard/clipboard-1.png',
      displayText: 'look at this\n\n@/tmp/clipboard/clipboard-1.png',
      savedImageCount: 1,
      promptImages: [
        {
          path: '/tmp/clipboard/clipboard-1.png',
          name: 'pasted_image.png',
          mimeType: 'image/png',
        },
      ],
    });
    mockReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), {}));

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'look at this' },
    });

    // The unreadable image is skipped (no image chunk) but the text echo and
    // the prompt itself still go through.
    // 読めない画像はスキップされる（画像チャンクは送られない）が、テキストのエコーとプロンプト自体は送られる。
    const imageEchoCallIndex = sendToWebView.mock.calls.findIndex(
      (call) =>
        (
          (call[0] as { type?: string; data?: unknown } | undefined)?.data as
            | { update?: { content?: { type?: string } } }
            | undefined
        )?.update?.content?.type === 'image',
    );
    expect(imageEchoCallIndex).toBe(-1);
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'transcriptUpdate',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'text',
            text: 'look at this',
          },
        },
      },
    });
    expect(agentManager.sendMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】MAX_IMAGE_SIZE を超える画像は、stat でサイズだけを確認し、readFile でメモリに読み込まずに
  // エコーをスキップすることを検証する（巨大な base64 を Webview に送ってメモリを圧迫しないため）。プロンプト自体は送る。
  it('skips oversized context images without reading them into memory', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'inspect image',
      displayText: 'inspect image',
      savedImageCount: 0,
      promptImages: [
        {
          path: '/workspace/huge.tiff',
          name: 'huge.tiff',
          mimeType: 'image/tiff',
        },
      ],
    });
    mockStat.mockResolvedValue({ size: MAX_IMAGE_SIZE + 1 });

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();
    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'inspect image' },
    });

    expect(mockStat).toHaveBeenCalledWith('/workspace/huge.tiff');
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(agentManager.sendMessage).toHaveBeenCalledTimes(1);
    expect(sendToWebView).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'transcriptUpdate',
        data: expect.objectContaining({
          update: expect.objectContaining({
            content: expect.objectContaining({ type: 'image' }),
          }),
        }),
      }),
    );
  });

  // 【補足】コンテキストとして添付されたワークスペース内のファイル（context 配列）の扱い:
  //   - すべてのファイルパスをテキストの先頭に並べる（ここでは画像と notes.md の 2 つ）
  //   - isImage: true のファイルは、加えて resource_link ブロックとしても送る（モデルが画像として見られるように）
  // パス中の空白は pathToFileURL で %20 にエンコードされる。
  it('sends image file context as prompt image blocks', async () => {
    mockProcessImageAttachments.mockImplementation(
      async (promptText: string) => ({
        formattedText: promptText,
        displayText: promptText,
        savedImageCount: 0,
        promptImages: [],
      }),
    );

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conversation-1',
      vi.fn(),
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: 'describe it',
        context: [
          {
            type: 'file',
            name: 'screen shot.png',
            value: '/workspace/screen shot.png',
            isImage: true,
          },
          {
            type: 'file',
            name: 'notes.md',
            value: '/workspace/notes.md',
            isImage: false,
          },
        ],
      },
    });

    expect(agentManager.sendMessage).toHaveBeenCalledWith(
      [
        {
          type: 'text',
          text: '/workspace/screen shot.png\n/workspace/notes.md\n\ndescribe it',
        },
        {
          type: 'resource_link',
          name: 'screen shot.png',
          mimeType: 'image/png',
          uri: pathToFileURL('/workspace/screen shot.png').href,
        },
      ],
      { submittedPrompt: 'describe it' },
    );
  });

  // 【補足】最初の送信後、ローカルの会話 ID（conversation-1）を ACP セッション ID（session-1）に付け替えようとして
  // renameConversationId が失敗（false: 既に同じ ID の会話がある等で衝突）した場合は、session-1 に切り替えず、
  // conversation-1 のまま維持し、session-1 宛てのタイトル更新も送らないことを検証する。
  // 【補足】syncCurrentConversationId は、実際には MessageRouter が会話 ID を全ハンドラーに配るためのコールバック。
  // ここでは handlerRef 経由でハンドラー自身の setCurrentConversationId を呼び、本物のルーターの動きを再現している
  // （コンストラクタに渡す時点ではまだ handler が無いため、ref オブジェクトで後から参照する）。
  it('does not switch to a colliding ACP session id when rename fails', async () => {
    mockProcessImageAttachments.mockImplementation(
      async (promptText: string) => ({
        formattedText: promptText,
        displayText: promptText,
        savedImageCount: 0,
        promptImages: [],
      }),
    );

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversation = {
      id: 'conversation-1',
      title: 'Conversation',
      messages: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue(conversation),
      getConversation: vi.fn().mockResolvedValue(conversation),
      addMessage: vi.fn().mockResolvedValue(undefined),
      renameConversationId: vi.fn().mockResolvedValue(false),
    };
    const sendToWebView = vi.fn();
    const handlerRef: { current: SessionMessageHandler | null } = {
      current: null,
    };
    const syncCurrentConversationId = vi.fn((id: string | null) => {
      handlerRef.current?.setCurrentConversationId(id);
    });

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
      syncCurrentConversationId,
    );
    handlerRef.current = handler;

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'first prompt' },
    });

    expect(conversationStore.renameConversationId).toHaveBeenCalledWith(
      'conversation-1',
      'session-1',
    );
    expect(syncCurrentConversationId).toHaveBeenCalledWith('conversation-1');
    expect(syncCurrentConversationId).not.toHaveBeenCalledWith('session-1');
    expect(handler.getCurrentConversationId()).toBe('conversation-1');
    expect(sendToWebView).not.toHaveBeenCalledWith({
      type: 'sessionTitleUpdated',
      data: {
        sessionId: 'session-1',
        title: 'first prompt',
      },
    });
  });

  // 【補足】上のテストの成功版: rename が成功したら、まず conversation-1、その後 session-1 の順で
  // ルーター（syncCurrentConversationId）経由で会話 ID が更新され、最終的に session-1 になることを検証する。
  // ハンドラーが自分のフィールドだけを書き換えると、他のハンドラーが古い ID を持ち続けてしまうため。
  it('syncs ACP session id alignment through the owning router setter', async () => {
    mockProcessImageAttachments.mockImplementation(
      async (promptText: string) => ({
        formattedText: promptText,
        displayText: promptText,
        savedImageCount: 0,
        promptImages: [],
      }),
    );

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversation = {
      id: 'conversation-1',
      title: 'Conversation',
      messages: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue(conversation),
      getConversation: vi.fn().mockResolvedValue(conversation),
      addMessage: vi.fn().mockResolvedValue(undefined),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();
    const handlerRef: { current: SessionMessageHandler | null } = {
      current: null,
    };
    const syncCurrentConversationId = vi.fn((id: string | null) => {
      handlerRef.current?.setCurrentConversationId(id);
    });

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
      syncCurrentConversationId,
    );
    handlerRef.current = handler;

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'first prompt' },
    });

    expect(syncCurrentConversationId).toHaveBeenCalledWith('conversation-1');
    expect(syncCurrentConversationId).toHaveBeenCalledWith('session-1');
    expect(handler.getCurrentConversationId()).toBe('session-1');
  });

  // 【補足】過去のセッション（archived-session）への切替（'switchQwenSession'）で、サーバー側での読み込み
  // （session/load）が失敗し、新しい ACP セッションを作ってフォールバックする場合の検証。
  // 拡張側が「現在の会話 ID」として保持するのは、Webview が見ている archived-session のままであること、
  // 新規セッションが作られること、'qwenSessionSwitched' が archived-session で通知されることを確認する。
  it('keeps currentConversationId aligned with the archived sessionId when session/load falls back to a new ACP session', async () => {
    const archivedSessionId = 'archived-session';
    const agentManager = {
      isConnected: true,
      currentSessionId: 'old-acp-session',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ id: archivedSessionId, cwd: '/workspace' }]),
      loadSessionViaAcp: vi
        .fn()
        .mockRejectedValue(new Error('session not found on server')),
      getSessionMessages: vi.fn().mockResolvedValue([]),
      createNewSession: vi.fn().mockResolvedValue('new-acp-session'),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'switchQwenSession',
      data: { sessionId: archivedSessionId },
    });

    // Backend-tracked current session must match the sessionId the webview sees,
    // otherwise rename/delete/title-update flows will target the wrong session
    // during the fallback window (see PR #3093 review).
    // バックエンドが追跡する現在のセッションは、Webview が見ている sessionId と一致していなければならない。
    // さもないと、フォールバック中に名前変更・削除・タイトル更新の処理が誤ったセッションを対象にしてしまう
    // （PR #3093 のレビュー参照）。
    expect(handler.getCurrentConversationId()).toBe(archivedSessionId);
    expect(agentManager.createNewSession).toHaveBeenCalled();
    expect(sendToWebView).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'qwenSessionSwitched',
        data: expect.objectContaining({ sessionId: archivedSessionId }),
      }),
    );
  });

  // 【補足】上と同じフォールバックで、'qwenSessionSwitched' に liveSessionId（実際に動いている新しい ACP セッション ID）
  // も含めて通知することを検証する。表示上のセッション ID（archived）と、実際に応答を流すセッション ID（new）が
  // 異なるため、両方を Webview に伝える必要がある。
  // 【補足】`ReturnType<typeof vi.fn>` は「vi.fn() の戻り値の型」。後から mockImplementation を設定するため型を明示している。
  it('publishes the fresh ACP session id as liveSessionId in the load-failure fallback boundary', async () => {
    const archivedSessionId = 'archived-session';
    const agentManager: {
      isConnected: boolean;
      currentSessionId: string | null;
      getSessionList: ReturnType<typeof vi.fn>;
      loadSessionViaAcp: ReturnType<typeof vi.fn>;
      getSessionMessages: ReturnType<typeof vi.fn>;
      createNewSession: ReturnType<typeof vi.fn>;
    } = {
      isConnected: true,
      currentSessionId: 'old-acp-session',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ id: archivedSessionId, cwd: '/workspace' }]),
      loadSessionViaAcp: vi
        .fn()
        .mockRejectedValue(new Error('session not found on server')),
      getSessionMessages: vi.fn().mockResolvedValue([]),
      createNewSession: vi.fn(),
    };
    // Mirror the real manager: session/new flips currentSessionId to the
    // freshly created ACP session.
    // 本物のマネージャーと同じ動きにする: session/new を実行すると、currentSessionId が
    // 新しく作られた ACP セッションに切り替わる。
    agentManager.createNewSession.mockImplementation(async () => {
      agentManager.currentSessionId = 'new-acp-session';
      return 'new-acp-session';
    });
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'switchQwenSession',
      data: { sessionId: archivedSessionId },
    });

    // The transcript filter must learn the live session id from the
    // boundary; otherwise every live frame of the fresh session is
    // dropped because it does not carry the archived id.
    // 会話表示のフィルターは、この境界通知から実際に動いているセッション ID を知る必要がある。さもないと、
    // 新しいセッションから届くすべての応答フレームが archived の ID を持たないという理由で捨てられてしまう。
    expect(sendToWebView).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'qwenSessionSwitched',
        data: expect.objectContaining({
          sessionId: archivedSessionId,
          liveSessionId: 'new-acp-session',
        }),
      }),
    );
  });

  // 【補足】'newQwenSession'（新しい会話を始める）で、既存セッションの再利用ではなく forceNew: true で
  // 必ず新しい ACP セッションを作り、ローカルの会話 ID を null に戻し、'conversationCleared' に新しいセッション ID を
  // 付けて通知することを検証する。
  // 【補足】currentSessionId を getter（get プロパティ）にして、createNewSession 実行後に値が変わる本物の挙動を再現している。
  it('forces a fresh ACP session when the webview requests a new session', async () => {
    let liveSessionId: string | null = 'session-1';
    const agentManager = {
      isConnected: true,
      get currentSessionId() {
        return liveSessionId;
      },
      createNewSession: vi.fn().mockImplementation(async () => {
        liveSessionId = 'session-2';
        return 'session-2';
      }),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conversation-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'newQwenSession',
    });

    expect(handler.getCurrentConversationId()).toBeNull();
    expect(agentManager.createNewSession).toHaveBeenCalledWith('/workspace', {
      forceNew: true,
    });
    // The boundary publishes the fresh session id so the transcript guard
    // drops trailing frames from the abandoned session instead of
    // adopting them into the new conversation.
    // この境界通知は新しいセッション ID を公開する。これにより会話表示のガードが、放棄した古いセッションから
    // 遅れて届くフレームを新しい会話に取り込まず、捨てられるようになる。
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'conversationCleared',
      data: { sessionId: 'session-2' },
    });
  });

  // 【補足】新しい会話で最初に送信したとき、会話作成を知らせる 'conversationLoaded' に
  // 実際の ACP セッション ID（sessionId）を含めることを検証する。
  it('publishes the live session id on the first-send conversationLoaded boundary', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'hello',
      displayText: 'hello',
      savedImageCount: 0,
      promptImages: [],
    });

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const conversationStore = {
      createConversation: vi
        .fn()
        .mockResolvedValue({ id: 'conversation-1', messages: [] }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      null,
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'hello' },
    });

    // The boundary re-pins the transcript guard; without the session id
    // the adopt-on-null window reopens for stale frames on every first
    // send of a fresh conversation.
    // この境界通知で会話表示のガードを再設定する。セッション ID が無いと、新しい会話で最初に送信するたびに
    // 「ID が null の間は最初に来たフレームを採用する」隙間が再び開き、古いフレームが紛れ込んでしまう。
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'conversationLoaded',
      data: expect.objectContaining({
        id: 'conversation-1',
        sessionId: 'session-1',
      }),
    });
  });

  // 【補足】入力が '/export html' のときは、CLI へプロンプトとして送らずに拡張側で横取りし、
  // exportSessionToFile で HTML に書き出すことを検証する。会話ストアにも保存しない。
  // 完了メッセージは Markdown のリンク付きで、localOnly: true（Webview 内だけで表示するローカル通知）として送る。
  it('intercepts /export html and uses the VSCode export flow instead of sending a prompt', async () => {
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ sessionId: 'session-1', cwd: '/workspace' }]),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '/export html',
      },
    });

    expect(mockExportSessionToFile).toHaveBeenCalledWith({
      sessionId: 'session-1',
      cwd: '/workspace',
      format: 'html',
    });
    expect(conversationStore.addMessage).not.toHaveBeenCalled();
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'message',
      data: expect.objectContaining({
        role: 'assistant',
        content:
          'Session exported to HTML: [export.html](file:///workspace/export.html)',
        // The confirmation never flows through ACP transcriptUpdate; without
        // localOnly the WebShell transcript renders it nowhere.
        // この完了通知は ACP の transcriptUpdate を通らないので、localOnly が無いと
        // WebShell の会話表示のどこにも描画されない。
        localOnly: true,
      }),
    });
  });

  // 【補足】エクスポート対象のセッション ID には、ローカルの会話 ID（conv_local_123）ではなく、
  // 実際の ACP セッション ID（session-1）を使うことを検証する。CLI が保存しているのは ACP セッションの履歴のため。
  it('prefers the active ACP session id over the local conversation id when exporting', async () => {
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ sessionId: 'session-1', cwd: '/workspace' }]),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conv_local_123',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '/export html',
      },
    });

    expect(mockExportSessionToFile).toHaveBeenCalledWith({
      sessionId: 'session-1',
      cwd: '/workspace',
      format: 'html',
    });
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】セッション一覧に cwd が見つからずワークスペースのパスにフォールバックする場合、
  // realpath でシンボリックリンクを解決した正規パス（例: macOS の /workspace → /private/workspace）を使うことを検証する。
  // CLI 側はセッションを正規化したパスで管理しているため、そろえないとセッションが見つからない。
  it('canonicalizes the workspace fallback before exporting', async () => {
    mockRealpath.mockResolvedValue('/private/workspace');
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi.fn().mockResolvedValue([]),
      sendMessage: vi.fn(),
    };
    const handler = new SessionMessageHandler(
      agentManager as never,
      {} as never,
      'session-1',
      vi.fn(),
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: '/export html' },
    });

    expect(mockExportSessionToFile).toHaveBeenCalledWith({
      sessionId: 'session-1',
      cwd: '/private/workspace',
      format: 'html',
    });
  });

  // 【補足】realpath が ENOENT（フォルダーが存在しない）で失敗しても、元のパスのままエクスポートを続け、
  // エラーを出さないことを検証する。
  it('still exports when the workspace folder no longer resolves', async () => {
    // A folder deleted, renamed, or unmounted while the window stays open must
    // not turn a rescuable transcript into an error toast: nothing on the
    // export path needs the directory to exist.
    // ウィンドウを開いたままフォルダーが削除・改名・アンマウントされても、救出可能な会話記録を
    // エラー通知で終わらせてはならない。エクスポートの処理経路にはディレクトリの存在を必要とするものが無い。
    mockRealpath.mockRejectedValue(
      Object.assign(new Error("realpath '/workspace'"), { code: 'ENOENT' }),
    );
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi.fn().mockResolvedValue([]),
      sendMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();
    const handler = new SessionMessageHandler(
      agentManager as never,
      {} as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: '/export html' },
    });

    expect(mockExportSessionToFile).toHaveBeenCalledWith({
      sessionId: 'session-1',
      cwd: '/workspace',
      format: 'html',
    });
    expect(
      sendToWebView.mock.calls.some(
        ([message]) => (message as { type?: string }).type === 'error',
      ),
    ).toBe(false);
  });

  // 【補足】ENOENT 以外（ここでは EACCES: 権限なし）の realpath 失敗は、エクスポートせずにエラーとして表示すること。
  it('surfaces a non-ENOENT workspace realpath failure instead of exporting', async () => {
    // Only ENOENT may fall back; swallowing EACCES/EIO/ELOOP would hide a
    // transient I/O failure behind a silently wrong export location.
    // フォールバックしてよいのは ENOENT だけ。EACCES/EIO/ELOOP を握りつぶすと、一時的な I/O 障害が
    // 「黙って誤った場所にエクスポートされる」という形で隠れてしまう。
    mockRealpath.mockRejectedValue(
      Object.assign(
        new Error("EACCES: permission denied, realpath '/workspace'"),
        { code: 'EACCES' },
      ),
    );
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi.fn().mockResolvedValue([]),
      sendMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();
    const handler = new SessionMessageHandler(
      agentManager as never,
      {} as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: '/export html' },
    });

    expect(mockExportSessionToFile).not.toHaveBeenCalled();
    expect(sendToWebView).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        data: expect.objectContaining({
          message: expect.stringContaining('EACCES'),
        }),
      }),
    );
  });

  // 【補足】引数なしの '/export' は、サブコマンド（html / md）が必要というエラーを表示し、エクスポートもプロンプト送信もしないこと。
  it('reports bare /export as a missing subcommand instead of exporting', async () => {
    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi.fn(),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '/export',
      },
    });

    expect(mockExportSessionToFile).not.toHaveBeenCalled();
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'error',
      data: { message: "Command '/export' requires a subcommand." },
    });
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】書き出し自体が失敗した場合（'disk full'）、「Failed to export session: …」というエラーを Webview に返すこと。
  it('reports export failures back to the user', async () => {
    mockExportSessionToFile.mockRejectedValue(new Error('disk full'));

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ sessionId: 'session-1', cwd: '/workspace' }]),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '/export md',
      },
    });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'error',
      data: { message: 'Failed to export session: disk full' },
    });
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】CLI への送信がタイムアウトした場合、「Request timed out…」という案内をアシスタント役のメッセージとして
  // localOnly: true 付きで送ることを検証する。ACP 経由の応答が無いので、localOnly を付けて
  // Webview の通知欄（notice slot）に表示させないとユーザーには何も見えない。
  it('tags the timeout message localOnly so the notice slot renders it', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'hello',
      displayText: 'hello',
      savedImageCount: 0,
      promptImages: [],
    });

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      sendMessage: vi.fn().mockRejectedValue(new Error('Request timeout')),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conversation-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'hello' },
    });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'message',
      data: expect.objectContaining({
        role: 'assistant',
        content:
          'Request timed out. This may be due to a network issue. Please try again.',
        localOnly: true,
      }),
    });
  });

  // 【補足】エージェント（CLI）に未接続のまま送信した場合、プロンプトは送らず、ユーザー自身のメッセージを
  // localOnly: true 付きで再投稿して通知欄に表示することを検証する（入力が消えたように見えないようにするため）。
  it('re-surfaces the user message as a local notice when the agent is not connected', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'hello',
      displayText: 'hello',
      savedImageCount: 0,
      promptImages: [],
    });

    const agentManager = {
      isConnected: false,
      currentSessionId: 'session-1',
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conversation-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'hello' },
    });

    // The eager echo stays untagged (the transcript renders it on
    // successful sends); the aborted send re-posts a tagged copy so the
    // user's own message is visible in the notice slot.
    // 先行して行うエコーにはタグを付けない（送信が成功すれば会話表示が描画する）。送信が中断された場合は
    // タグ付きのコピーを再投稿し、ユーザー自身のメッセージが通知欄に見えるようにする。
    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'message',
      data: expect.objectContaining({
        role: 'user',
        content: 'hello',
        localOnly: true,
      }),
    });
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】セッションが未作成（currentSessionId: null）で、その場での作成（createNewSession）にも失敗した場合も、
  // 同様にユーザーのメッセージを localOnly で再投稿し、プロンプトは送らないことを検証する。
  it('re-surfaces the user message as a local notice when session creation fails', async () => {
    mockProcessImageAttachments.mockResolvedValue({
      formattedText: 'hello',
      displayText: 'hello',
      savedImageCount: 0,
      promptImages: [],
    });

    const agentManager = {
      isConnected: true,
      currentSessionId: null,
      createNewSession: vi.fn().mockRejectedValue(new Error('spawn failed')),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn().mockResolvedValue({ id: 'conversation-1' }),
      getConversation: vi.fn().mockResolvedValue(null),
      addMessage: vi.fn(),
      renameConversationId: vi.fn().mockResolvedValue(true),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'conversation-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: { text: 'hello' },
    });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'message',
      data: expect.objectContaining({
        role: 'user',
        content: 'hello',
        localOnly: true,
      }),
    });
    expect(agentManager.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】書き出したファイル名に空白・括弧・# が含まれる場合、Markdown のリンク先 URL では
  // %20 %28 %23 %29 のようにエンコードすることを検証する。そのままだと Markdown のリンク構文（括弧）や
  // URL のフラグメント（#）として誤解釈され、リンクが壊れる。
  it('encodes exported file links before rendering markdown', async () => {
    mockExportSessionToFile.mockResolvedValue({
      filename: 'export (#1).html',
      uri: { fsPath: '/workspace/export (#1).html' },
    });

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ sessionId: 'session-1', cwd: '/workspace' }]),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '/export html',
      },
    });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'message',
      data: expect.objectContaining({
        role: 'assistant',
        content:
          'Session exported to HTML: [export (#1).html](file:///workspace/export%20%28%231%29.html)',
      }),
    });
  });

  // 【補足】モデル変更（'setModel'）時に、提供終了した Qwen OAuth 無料枠のモデルを防御的に拒否する処理のテスト群
  // （Issue #3745）。古い設定や復元されたセッションから終了済みモデルが選ばれても、そのまま使わせないため。
  describe('handleSetModel — discontinued model defensive validation (Issue #3745)', () => {
    // 【補足】'qwen3-coder-plus(qwen-oauth)' のような通常の Qwen OAuth モデルは拒否し、setModelFromUi を呼ばず、
    // 提供終了（2026-04-15）を伝えるエラーダイアログと Webview へのエラーの両方を出すこと。
    it('rejects a non-runtime Qwen OAuth model and surfaces an error', async () => {
      const setModelFromUi = vi.fn();
      const agentManager = {
        isConnected: true,
        currentSessionId: 'session-1',
        setModelFromUi,
      };
      const sendToWebView = vi.fn();
      const handler = new SessionMessageHandler(
        agentManager as never,
        {} as never,
        null,
        sendToWebView,
      );

      await handler.handle({
        type: 'setModel',
        data: { modelId: 'qwen3-coder-plus(qwen-oauth)' },
      });

      expect(setModelFromUi).not.toHaveBeenCalled();
      expect(mockShowErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining(
          'Qwen OAuth free tier was discontinued on 2026-04-15',
        ),
      );
      expect(sendToWebView).toHaveBeenCalledWith({
        type: 'error',
        data: expect.objectContaining({
          message: expect.stringContaining('discontinued'),
        }),
      });
    });

    // 【補足】'$runtime|qwen-oauth|…' の形式（実行中のセッションが持つランタイムのモデル情報のスナップショット）は
    // 拒否せずそのまま通すこと。【推測】現在のセッションの状態を表すだけで新たに選択するものではないため。
    it('allows a runtime Qwen OAuth snapshot to pass through', async () => {
      const setModelFromUi = vi.fn().mockResolvedValue(undefined);
      const agentManager = {
        isConnected: true,
        currentSessionId: 'session-1',
        setModelFromUi,
      };
      const sendToWebView = vi.fn();
      const handler = new SessionMessageHandler(
        agentManager as never,
        {} as never,
        null,
        sendToWebView,
      );

      await handler.handle({
        type: 'setModel',
        data: {
          modelId: '$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)',
        },
      });

      expect(setModelFromUi).toHaveBeenCalledWith(
        '$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)',
      );
      expect(mockShowErrorMessage).not.toHaveBeenCalled();
    });

    // 【補足】他プロバイダーのモデル（'gpt-4(openai)'）を誤って拒否しないこと（誤検知の退行防止）。
    it('passes through other-provider models (regression — no false positives)', async () => {
      const setModelFromUi = vi.fn().mockResolvedValue(undefined);
      const agentManager = {
        isConnected: true,
        currentSessionId: 'session-1',
        setModelFromUi,
      };
      const sendToWebView = vi.fn();
      const handler = new SessionMessageHandler(
        agentManager as never,
        {} as never,
        null,
        sendToWebView,
      );

      await handler.handle({
        type: 'setModel',
        data: { modelId: 'gpt-4(openai)' },
      });

      expect(setModelFromUi).toHaveBeenCalledWith('gpt-4(openai)');
      expect(mockShowErrorMessage).not.toHaveBeenCalled();
    });
  });
  // 【補足】Windows のパス（D:\aplikacja\file.md）に書き出した場合、リンクが file:///D:/aplikacja/file.md となり、
  // ドライブレターの後のコロンを %3A にエンコードしてしまわないことを検証する（エンコードするとリンクが開けない）。
  it('preserves the drive-letter colon in Windows exported file links', async () => {
    mockExportSessionToFile.mockResolvedValue({
      filename: 'file.md',
      uri: { fsPath: 'D:\\aplikacja\\file.md' },
    });

    const agentManager = {
      isConnected: true,
      currentSessionId: 'session-1',
      getSessionList: vi
        .fn()
        .mockResolvedValue([{ sessionId: 'session-1', cwd: '/workspace' }]),
      sendMessage: vi.fn(),
    };
    const conversationStore = {
      createConversation: vi.fn(),
      getConversation: vi.fn(),
      addMessage: vi.fn(),
    };
    const sendToWebView = vi.fn();

    const handler = new SessionMessageHandler(
      agentManager as never,
      conversationStore as never,
      'session-1',
      sendToWebView,
    );

    await handler.handle({
      type: 'sendMessage',
      data: {
        text: '/export md',
      },
    });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'message',
      data: expect.objectContaining({
        role: 'assistant',
        content:
          'Session exported to MD: [file.md](file:///D:/aplikacja/file.md)',
      }),
    });
  });
});
