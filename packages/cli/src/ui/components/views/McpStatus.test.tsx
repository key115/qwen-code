/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import { McpStatus } from './McpStatus.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core';
import { MessageType } from '../../types.js';

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーの状態一覧を表示する McpStatus.tsx のテスト。
// McpStatus は会話履歴アイテム（type: MCP_STATUS）として HistoryItemDisplay.tsx から描画され、
// サーバーごとの接続状態・OAuth 認証状態・提供ツール/プロンプト・ブロックされたサーバーなどを表示する。
// 各 it は props を 1 つだけ変えて描画し、結果をスナップショット（__snapshots__ に保存された期待出力）と
// 比較する。表示文言やレイアウトが意図せず変わると失敗し、変更を意図した場合は --update で更新する。
describe('McpStatus', () => {
  // 【補足】全テスト共通の props。接続済み（CONNECTED）のサーバー 1 台と、そのツール 1 つを持つ。
  // serverStatus はサーバー名から接続状態を返す関数で、本番では core の getMCPServerStatus が渡される。
  // 各テストはスプレッド構文 {...baseProps} の後に上書きしたい props だけを書く。
  const baseProps = {
    type: MessageType.MCP_STATUS,
    servers: {
      'server-1': {
        url: 'http://localhost:8080',
        name: 'server-1',
        description: 'A test server',
      },
    },
    tools: [
      {
        serverName: 'server-1',
        name: 'tool-1',
        description: 'A test tool',
        schema: {
          parameters: {
            type: 'object',
            properties: {
              param1: { type: 'string' },
            },
          },
        },
      },
    ],
    prompts: [],
    blockedServers: [],
    serverStatus: () => MCPServerStatus.CONNECTED,
    authStatus: {},
    discoveryInProgress: false,
    connectingServers: [],
    showDescriptions: true,
    showSchema: false,
    showTips: false,
  };

  it('renders correctly with a connected server', () => {
    const { lastFrame } = render(<McpStatus {...baseProps} />);
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】authStatus（サーバー名 → OAuth 状態）の 3 パターン（認証済み/期限切れ/未認証）の表示を確認する。
  it('renders correctly with authenticated OAuth status', () => {
    const { lastFrame } = render(
      <McpStatus {...baseProps} authStatus={{ 'server-1': 'authenticated' }} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders correctly with expired OAuth status', () => {
    const { lastFrame } = render(
      <McpStatus {...baseProps} authStatus={{ 'server-1': 'expired' }} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders correctly with unauthenticated OAuth status', () => {
    const { lastFrame } = render(
      <McpStatus
        {...baseProps}
        authStatus={{ 'server-1': 'unauthenticated' }}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】切断状態のサーバーの表示。
  it('renders correctly with a disconnected server', () => {
    const { lastFrame } = render(
      <McpStatus
        {...baseProps}
        serverStatus={() => MCPServerStatus.DISCONNECTED}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】ツール探索（discovery）中であることを示す表示。
  it('renders correctly when discovery is in progress', () => {
    const { lastFrame } = render(
      <McpStatus {...baseProps} discoveryInProgress={true} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】showSchema が true のとき、ツールの引数スキーマ（parameters）も表示されること。
  it('renders correctly with schema enabled', () => {
    const { lastFrame } = render(
      <McpStatus {...baseProps} showSchema={true} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】スキーマが parameters ではなく parametersJsonSchema（生の JSON Schema 形式）で
  // 渡された場合も同様に表示できること。
  it('renders correctly with parametersJsonSchema', () => {
    const { lastFrame } = render(
      <McpStatus
        {...baseProps}
        tools={[
          {
            serverName: 'server-1',
            name: 'tool-1',
            description: 'A test tool',
            schema: {
              parametersJsonSchema: {
                type: 'object',
                properties: {
                  param1: { type: 'string' },
                },
              },
            },
          },
        ]}
        showSchema={true}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】使い方のヒント（tips）の表示。
  it('renders correctly with tips enabled', () => {
    const { lastFrame } = render(<McpStatus {...baseProps} showTips={true} />);
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】MCP サーバーが提供するプロンプト（MCP prompts）の一覧表示。
  it('renders correctly with prompts', () => {
    const { lastFrame } = render(
      <McpStatus
        {...baseProps}
        prompts={[
          {
            serverName: 'server-1',
            name: 'prompt-1',
            description: 'A test prompt',
          },
        ]}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】設定で許可されず起動しなかった（ブロックされた）サーバーと、それを要求した拡張機能名の表示。
  it('renders correctly with a blocked server', () => {
    const { lastFrame } = render(
      <McpStatus
        {...baseProps}
        blockedServers={[{ name: 'server-1', extensionName: 'test-extension' }]}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】接続中（CONNECTING）のサーバーの表示。
  it('renders correctly with a connecting server', () => {
    const { lastFrame } = render(
      <McpStatus
        {...baseProps}
        serverStatus={() => MCPServerStatus.CONNECTING}
        connectingServers={['server-1']}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });
});
