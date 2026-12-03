/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のメモリ（QWEN.md などのコンテキストファイル＝「context 層」と、
// 自動メモリ＝「auto-memory 層」）を INFO メッセージとして表示する処理 createShowMemoryAction
// （./useShowMemoryCommand.ts）の単体テスト。
// - 2 つの層がどちらも空でなければ区切り線（\n\n---\n\n）でつなぎ、片方だけなら区切り無しで表示し、
//   両方空なら「No hierarchical memory」と案内することを検証する。
// - Config は表示に必要な 4 メソッドだけを持つモック、addMessage は表示メッセージを配列に貯めるスパイ。

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】core のモジュール全体を読み込まないよう、使われる createDebugLogger だけを差し替える。
// vi.mock は import より前に巻き上げられるので、モックの中身は vi.hoisted で先に作っておく。
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    isEnabled: vi.fn().mockReturnValue(false),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('@qwen-code/qwen-code-core', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import { createShowMemoryAction } from './useShowMemoryCommand.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { MessageType, type Message } from '../types.js';

// 【補足】モック Config に返させる値。userMemory = context 層の結合済みテキスト、
// autoMemoryPrompt = 自動メモリの方針（安定部分）、autoMemoryContext = 最新の目録（リクエストごとの部分）、
// fileCount = 読み込んだコンテキストファイル数。
interface MockConfigOptions {
  userMemory?: string;
  autoMemoryPrompt?: string;
  autoMemoryContext?: string;
  fileCount?: number;
}

function createMockConfig({
  userMemory = '',
  autoMemoryPrompt = '',
  autoMemoryContext = '',
  fileCount = 0,
}: MockConfigOptions): Config {
  return {
    getUserMemory: () => userMemory,
    getAutoMemoryPrompt: () => autoMemoryPrompt,
    getAutoMemoryContext: () => autoMemoryContext,
    getMemoryFileCount: () => fileCount,
  } as unknown as Config;
}

// 【補足】settings はコンテキストファイル名（表示文言に使う）だけ持たせる。
const mockSettings = {
  merged: { context: { fileName: 'QWEN.md' } },
} as unknown as LoadedSettings;

describe('createShowMemoryAction', () => {
  let addMessage: (message: Message) => void;
  let messages: Message[];

  beforeEach(() => {
    messages = [];
    addMessage = vi.fn((message: Message) => {
      messages.push(message);
    });
  });

  // 【補足】Extract<U, T> はユニオン型 U から T に代入できる型だけを取り出すユーティリティ型。
  // Message（複数種のメッセージのユニオン）から content: string を持つものに絞っている。
  type InfoMessage = Extract<Message, { content: string }>;

  // 【補足】出力されたメッセージから「結合済みメモリ内容」の INFO を探す。
  // `(m): m is InfoMessage =>` は型ガード（type guard）で、find の戻り値を InfoMessage 型に絞り込む。
  const getCombinedMemoryMessage = (): InfoMessage | undefined =>
    messages.find(
      (m): m is InfoMessage =>
        m.type === MessageType.INFO &&
        m.content.startsWith('Current combined memory content:'),
    );

  it('joins the context and auto-memory layers with the section separator when both are non-empty', async () => {
    const config = createMockConfig({
      userMemory: '# Context\nProject convention.',
      autoMemoryPrompt: '# auto memory\nMEMORY.md index.',
      fileCount: 1,
    });

    await createShowMemoryAction(config, mockSettings, addMessage)();

    const combined = getCombinedMemoryMessage();
    expect(combined).toBeDefined();
    expect(combined!.content).toContain(
      '# Context\nProject convention.\n\n---\n\n# auto memory\nMEMORY.md index.',
    );
  });

  it('renders only the context layer without a separator when auto-memory is empty', async () => {
    const config = createMockConfig({
      userMemory: '# Context\nProject convention.',
      autoMemoryPrompt: '',
      fileCount: 1,
    });

    await createShowMemoryAction(config, mockSettings, addMessage)();

    const combined = getCombinedMemoryMessage();
    expect(combined).toBeDefined();
    expect(combined!.content).toContain('# Context\nProject convention.');
    expect(combined!.content).not.toContain('---');
  });

  it('renders only the auto-memory layer without a separator when context is empty', async () => {
    const config = createMockConfig({
      userMemory: '',
      autoMemoryPrompt: '# auto memory\nMEMORY.md index.',
      fileCount: 0,
    });

    await createShowMemoryAction(config, mockSettings, addMessage)();

    const combined = getCombinedMemoryMessage();
    expect(combined).toBeDefined();
    expect(combined!.content).toContain('# auto memory\nMEMORY.md index.');
    expect(combined!.content).not.toContain('---');
  });

  // 【補足】空白や改行だけの userMemory も「空」とみなすことを含めて検証する。
  it('reports no memory (and emits no combined-content message) when both layers are empty', async () => {
    const config = createMockConfig({
      userMemory: '   \n\n  ',
      autoMemoryPrompt: '',
      fileCount: 0,
    });

    await createShowMemoryAction(config, mockSettings, addMessage)();

    expect(getCombinedMemoryMessage()).toBeUndefined();
    expect(
      messages.some(
        (m) =>
          m.type === MessageType.INFO &&
          m.content.includes('No hierarchical memory'),
      ),
    ).toBe(true);
  });
});

// 【補足】自動メモリは「安定した方針（policy）」と「リクエスト時だけ付ける目録（catalog）」の 2 部構成。
// 表示では両方を区切り線でつないで見せることを確認する（describe の外に置かれた単独のテスト）。
it('shows the request-only catalog together with stable memory policy', async () => {
  const config = createMockConfig({
    autoMemoryPrompt: 'stable policy',
    autoMemoryContext: 'latest catalog',
  });
  const addMessage = vi.fn();
  await createShowMemoryAction(config, mockSettings, addMessage)();
  expect(addMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      content: expect.stringContaining(
        'stable policy\n\n---\n\nlatest catalog',
      ),
    }),
  );
});
