/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/tools` コマンド（toolsCommand.ts）のテスト。
// /tools は LLM が使えるツール（ファイル読み取り・シェル実行など。Tool Calling の対象）の一覧を
// 画面履歴に TOOLS_LIST 項目として追加する。Config.getToolRegistry() をモックし、
// 説明文の表示切替（`desc` 引数）、遅延読み込み（deferred）ツールの印、メディアポリシー用ツールの
// fixedOnly 印などが正しく付くかを検証する。結果は戻り値ではなく ui.addItem の呼び出し引数で確認する。
import { describe, it, expect } from 'vitest';
import { toolsCommand } from './toolsCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';
import type { Tool } from '@qwen-code/qwen-code-core';

// Mock tools for testing
// テスト用のモックツール。
const mockTools = [
  {
    name: 'file-reader',
    displayName: 'File Reader',
    description: 'Reads files from the local system.',
    schema: {},
  },
  {
    name: 'code-editor',
    displayName: 'Code Editor',
    description: 'Edits code files.',
    schema: {},
  },
] as Tool[];

describe('toolsCommand', () => {
  it('opts in to running during streaming', () => {
    expect(toolsCommand.canRunDuringStreaming).toBe(true);
  });

  // 【補足】ツールレジストリが取れない（初期化前など）場合はエラー項目を表示する。
  it('should display an error if the tool registry is unavailable', async () => {
    const mockContext = createMockCommandContext({
      services: {
        config: {
          getToolRegistry: () => undefined,
        },
      },
    });

    if (!toolsCommand.action) throw new Error('Action not defined');
    await toolsCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: 'Could not retrieve tool registry.',
      },
      expect.any(Number),
    );
  });

  it('should display "No tools available" when none are found', async () => {
    const mockContext = createMockCommandContext({
      services: {
        config: {
          getToolRegistry: () => ({
            getAllTools: () => [] as Tool[],
            isDeferredAndHidden: () => false,
          }),
        },
      },
    });

    if (!toolsCommand.action) throw new Error('Action not defined');
    await toolsCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.TOOLS_LIST,
        tools: [],
        showDescriptions: false,
      },
      expect.any(Number),
    );
  });

  // 【補足】既定では説明文なし（showDescriptions: false）で一覧を出す。
  // mock.calls[0] は「1 回目の呼び出しの引数配列」。その先頭要素を分割代入で取り出している。
  it('should list tools without descriptions by default', async () => {
    const mockContext = createMockCommandContext({
      services: {
        config: {
          getToolRegistry: () => ({
            getAllTools: () => mockTools,
            isDeferredAndHidden: () => false,
          }),
        },
      },
    });

    if (!toolsCommand.action) throw new Error('Action not defined');
    await toolsCommand.action(mockContext, '');

    const [message] = (mockContext.ui.addItem as vi.Mock).mock.calls[0];
    expect(message.type).toBe(MessageType.TOOLS_LIST);
    expect(message.showDescriptions).toBe(false);
    expect(message.tools).toHaveLength(2);
    expect(message.tools[0].displayName).toBe('File Reader');
    expect(message.tools[1].displayName).toBe('Code Editor');
  });

  // 【補足】deferred（遅延）ツールとは、トークン節約のため最初はモデルにスキーマを送らず、必要になってから
  // 読み込むツール【推測】。isDeferredAndHidden が true のツールには deferred: true が付き、
  // 設定 tools.eager（常に最初から読み込むツールの許可リスト）の効果をユーザーが一覧で確認できる。
  it('marks deferred tools so a tools.eager allowlist is visible (#10075)', async () => {
    const mockContext = createMockCommandContext({
      services: {
        config: {
          getToolRegistry: () => ({
            getAllTools: () => mockTools,
            isDeferredAndHidden: (name: string) => name === 'code-editor',
          }),
        },
      },
    });

    if (!toolsCommand.action) throw new Error('Action not defined');
    await toolsCommand.action(mockContext, '');

    const [message] = (mockContext.ui.addItem as vi.Mock).mock.calls[0];
    expect(message.tools[0].deferred).toBe(false);
    expect(message.tools[1].deferred).toBe(true);
  });

  // 【補足】`/tools desc` と引数を付けると説明文も表示する。
  it('should list tools with descriptions when "desc" arg is passed', async () => {
    const mockContext = createMockCommandContext({
      services: {
        config: {
          getToolRegistry: () => ({
            getAllTools: () => mockTools,
            isDeferredAndHidden: () => false,
          }),
        },
      },
    });

    if (!toolsCommand.action) throw new Error('Action not defined');
    await toolsCommand.action(mockContext, 'desc');

    const [message] = (mockContext.ui.addItem as vi.Mock).mock.calls[0];
    expect(message.type).toBe(MessageType.TOOLS_LIST);
    expect(message.showDescriptions).toBe(true);
    expect(message.tools).toHaveLength(2);
    expect(message.tools[0].description).toBe(
      'Reads files from the local system.',
    );
    expect(message.tools[1].description).toBe('Edits code files.');
  });

  // 【補足】メディアポリシー用ツール（画像の縮小など、CLI 側が自動で使う処理）は、既定ではモデルに公開されない。
  // その場合は一覧で fixedOnly（固定処理専用＝モデルからは呼べない）と表示する。
  // 設定 modelAccess.enabled でモデルに再公開したツールや、通常ツールには fixedOnly を付けない。
  it('flags hidden media-policy tools as fixedOnly, but not model-enabled ones', async () => {
    const mediaTools = [
      {
        name: 'omni_downsample_image',
        displayName: 'DownsampleImage',
        description: 'Downsamples an image.',
        schema: {},
        // Media-policy tool with no modelAccess entry → hidden from the
        // model's declarations → must surface as fixed-only in /tools.
        // 日本語
        // modelAccess の設定がないメディアポリシー用ツール → モデル向けの宣言から隠される
        // → /tools では fixed-only として表示されなければならない。
        mediaPolicyDescriptor: {
          kind: 'media_policy',
          inputMediaTypes: ['image'],
          outputs: [],
        },
      },
      {
        name: 'omni_probe_media',
        displayName: 'ProbeMedia',
        description: 'Probes media metadata.',
        schema: {},
        // Same descriptor, but modelAccess.enabled below re-exposes it to
        // the model, so it must NOT carry the fixed-only marker.
        // 日本語
        // 記述子は同じだが、下の modelAccess.enabled によってモデルに再公開されるので、
        // fixed-only の印を付けてはいけない。
        mediaPolicyDescriptor: {
          kind: 'media_policy',
          inputMediaTypes: ['image'],
          outputs: [],
        },
      },
      ...mockTools,
    ] as Tool[];
    const mockContext = createMockCommandContext({
      services: {
        config: {
          getToolRegistry: () => ({
            getAllTools: () => mediaTools,
            isDeferredAndHidden: () => false,
          }),
          getOmniPolicyToolsSettings: () => ({
            omni_probe_media: { modelAccess: { enabled: true } },
          }),
        },
      },
    });

    if (!toolsCommand.action) throw new Error('Action not defined');
    await toolsCommand.action(mockContext, '');

    const [message] = (mockContext.ui.addItem as vi.Mock).mock.calls[0];
    expect(message.tools).toHaveLength(4);
    expect(message.tools[0]).toMatchObject({
      name: 'omni_downsample_image',
      fixedOnly: true,
    });
    expect(message.tools[1].fixedOnly).toBeUndefined();
    expect(message.tools[2].fixedOnly).toBeUndefined();
    expect(message.tools[3].fixedOnly).toBeUndefined();
  });
});
