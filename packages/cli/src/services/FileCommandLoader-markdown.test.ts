/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileCommandLoader.ts が Markdown 形式（.md）のカスタムコマンドを
// 読み込めることを検証する単体テスト。.md コマンドは先頭の YAML frontmatter（`---` で囲んだ部分）に
// description / argument-hint を書き、本文がそのままプロンプトになる。従来の .toml 形式と共存する。
// mock-fs ではなく OS の一時ディレクトリに実ファイルを書いて読み込ませている。
// コマンドの探索先は private メソッド getCommandDirectories() を `loader['getCommandDirectories']` で
// 一時的に差し替えて一時ディレクトリだけにしている（TypeScript の private はコンパイル時の制約なので、
// ブラケット記法ならテストから触れる。Java のリフレクションに近い使い方）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileCommandLoader } from './FileCommandLoader.js';

describe('FileCommandLoader - Markdown support', () => {
  let tempDir: string;

  beforeAll(async () => {
    // Create a temporary directory for test commands
    // テスト用コマンドを置く一時ディレクトリを作る（全テストで共有）
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-md-test-'));
  });

  afterAll(async () => {
    // Clean up
    // 後片付け
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】frontmatter 付きの .md から、ファイル名がコマンド名に、description と
  // argument-hint（補完時の引数ヒント）がコマンドの属性になることを検証する。
  it('should load markdown commands with frontmatter', async () => {
    // Create a test markdown command file
    // テスト用の Markdown コマンドファイルを作る
    const mdContent = `---
description: Test markdown command
argument-hint: "[issue-number]"
---

This is a test prompt from markdown.`;

    const commandPath = path.join(tempDir, 'test-command.md');
    await fs.writeFile(commandPath, mdContent, 'utf-8');

    // Create loader with temp dir as command source
    // 一時ディレクトリをコマンドの読み込み元とするローダーを作る（config は null）
    const loader = new FileCommandLoader(null);

    // Mock the getCommandDirectories to return our temp dir
    // getCommandDirectories を差し替え、一時ディレクトリだけを返すようにする
    const originalMethod = loader['getCommandDirectories'];
    loader['getCommandDirectories'] = () => [{ path: tempDir }];

    try {
      const commands = await loader.loadCommands(new AbortController().signal);

      expect(commands).toHaveLength(1);
      expect(commands[0].name).toBe('test-command');
      expect(commands[0].description).toBe('Test markdown command');
      expect(commands[0].argumentHint).toBe('[issue-number]');
    } finally {
      // Restore original method
      // 元のメソッドに戻す
      loader['getCommandDirectories'] = originalMethod;
    }
  });

  // 【補足】frontmatter が無い .md でも読み込め、description は既定の「Custom command from ...」になることを検証する。
  // 【補足】tempDir は全テスト共有なので前テストのファイルも残っている。そのため件数ではなく名前で探している。
  it('should load markdown commands without frontmatter', async () => {
    // Create a test markdown command file without frontmatter
    // frontmatter のない Markdown コマンドファイルを作る
    const mdContent = 'This is a simple prompt without frontmatter.';

    const commandPath = path.join(tempDir, 'simple-command.md');
    await fs.writeFile(commandPath, mdContent, 'utf-8');

    const loader = new FileCommandLoader(null);
    const originalMethod = loader['getCommandDirectories'];
    loader['getCommandDirectories'] = () => [{ path: tempDir }];

    try {
      const commands = await loader.loadCommands(new AbortController().signal);

      const simpleCommand = commands.find(
        (cmd) => cmd.name === 'simple-command',
      );
      expect(simpleCommand).toBeDefined();
      expect(simpleCommand?.description).toContain('Custom command from');
    } finally {
      loader['getCommandDirectories'] = originalMethod;
    }
  });

  // 【補足】Windows のエディタで保存されがちな、先頭の BOM（﻿）と改行 CRLF（\r\n）を含む .md でも
  // frontmatter を正しく解析できることを検証する。これが無いと description が取れず既定文になってしまう。
  it('should load markdown commands with BOM and CRLF frontmatter', async () => {
    const mdContent =
      '\uFEFF---\r\ndescription: Windows markdown command\r\n---\r\n\r\nPrompt from windows markdown.\r\n';

    const commandPath = path.join(tempDir, 'windows-command.md');
    await fs.writeFile(commandPath, mdContent, 'utf-8');

    const loader = new FileCommandLoader(null);
    const originalMethod = loader['getCommandDirectories'];
    loader['getCommandDirectories'] = () => [{ path: tempDir }];

    try {
      const commands = await loader.loadCommands(new AbortController().signal);
      const windowsCommand = commands.find(
        (cmd) => cmd.name === 'windows-command',
      );

      expect(windowsCommand).toBeDefined();
      expect(windowsCommand?.description).toBe('Windows markdown command');
    } finally {
      loader['getCommandDirectories'] = originalMethod;
    }
  });

  // 【補足】同じディレクトリに .toml と .md が混在しても、両方を読み込めることを検証する。
  it('should load both toml and markdown commands', async () => {
    // Create both TOML and Markdown files
    // TOML と Markdown の両方のファイルを作る
    const tomlContent = `prompt = "TOML prompt"
description = "TOML command"`;

    const mdContent = `---
description: Markdown command
---

Markdown prompt`;

    await fs.writeFile(
      path.join(tempDir, 'toml-cmd.toml'),
      tomlContent,
      'utf-8',
    );
    await fs.writeFile(path.join(tempDir, 'md-cmd.md'), mdContent, 'utf-8');

    const loader = new FileCommandLoader(null);
    const originalMethod = loader['getCommandDirectories'];
    loader['getCommandDirectories'] = () => [{ path: tempDir }];

    try {
      const commands = await loader.loadCommands(new AbortController().signal);

      const tomlCommand = commands.find((cmd) => cmd.name === 'toml-cmd');
      const mdCommand = commands.find((cmd) => cmd.name === 'md-cmd');

      expect(tomlCommand).toBeDefined();
      expect(tomlCommand?.description).toBe('TOML command');

      expect(mdCommand).toBeDefined();
      expect(mdCommand?.description).toBe('Markdown command');
    } finally {
      loader['getCommandDirectories'] = originalMethod;
    }
  });
});
