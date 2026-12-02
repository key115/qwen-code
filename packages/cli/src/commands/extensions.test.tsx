/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { extensionsCommand } from './extensions.js';
import { updateCommand } from './extensions/update.js';
import { disableCommand } from './extensions/disable.js';
import { enableCommand } from './extensions/enable.js';
import { linkCommand } from './extensions/link.js';
import { newCommand } from './extensions/new.js';
import yargs from 'yargs';

// 【補足】このファイルの役割: extensions.ts の親コマンド `qwen extensions <command>` と、
// その下のサブコマンド（install / uninstall / list / update / disable / enable / link / new）が
// yargs に正しく登録されているかを確かめるテスト。
// 実際の処理は行わず、主に「必須引数が無いと yargs の検証エラーになる」ことで登録を確認している。
// .fail(false) は yargs が検証エラー時にプロセスを終了せず例外を投げるようにする設定、
// .locale('en') はエラーメッセージを英語に固定して文字列比較できるようにする設定。
// 各サブコマンドの詳細な挙動は extensions/ 配下の *.test.ts で検証している。
describe('extensions command', () => {
  it('should have correct command name', () => {
    expect(extensionsCommand.command).toBe('extensions <command>');
  });

  it('should have a description', () => {
    expect(extensionsCommand.describe).toBe('Manage Qwen Code extensions.');
  });

  it('should require a subcommand', () => {
    const parser = yargs([])
      .command(extensionsCommand)
      .fail(false)
      .locale('en');

    expect(() => parser.parse('extensions')).toThrow();
  });

  it('should register install subcommand', () => {
    const parser = yargs([])
      .command(extensionsCommand)
      .fail(false)
      .locale('en');

    // This should throw as 'install' requires a source argument
    // install にはインストール元の引数が必須なので、例外になるはず。
    expect(() => parser.parse('extensions install')).toThrow(
      'Not enough non-option arguments',
    );
  });

  it('should register uninstall subcommand', () => {
    const parser = yargs([])
      .command(extensionsCommand)
      .fail(false)
      .locale('en');

    expect(() => parser.parse('extensions uninstall')).toThrow(
      'Not enough non-option arguments',
    );
  });

  it('should register list subcommand', async () => {
    const parser = yargs([])
      .command(extensionsCommand)
      .fail(false)
      .locale('en');

    // list doesn't require arguments, so it should not throw. Awaiting
    // parseAsync keeps the async handler in-band: a failing list must
    // surface as this test's failure, not float past the file's teardown
    // as an unhandled rejection.
    // list は引数が不要なので例外にならない。
    // parseAsync の完了を待ち、非同期ハンドラーの失敗をこのテストの失敗として扱う。
    // テスト後の後片付けが済んでから未処理の拒否が発生するのを防ぐ。
    await expect(parser.parseAsync('extensions list')).resolves.toBeDefined();
  });

  // 【補足】以下はサブコマンドを単独で yargs に登録して検証する。update は「名前か --all のどちらか必須」という
  // 独自の検証（check）を持つので、そのメッセージで判定している。
  it('should register update subcommand', () => {
    const parser = yargs([]).command(updateCommand).fail(false).locale('en');

    expect(() => parser.parse('update')).toThrow(
      'Either an extension name or --all must be provided',
    );
  });

  it('should register disable subcommand', () => {
    const parser = yargs([]).command(disableCommand).fail(false).locale('en');

    expect(() => parser.parse('disable')).toThrow(
      'Not enough non-option arguments',
    );
  });

  it('should register enable subcommand', () => {
    const parser = yargs([]).command(enableCommand).fail(false).locale('en');

    expect(() => parser.parse('enable')).toThrow(
      'Not enough non-option arguments',
    );
  });

  it('should register link subcommand', () => {
    const parser = yargs([]).command(linkCommand).fail(false).locale('en');

    expect(() => parser.parse('link')).toThrow(
      'Not enough non-option arguments',
    );
  });

  // 【補足】new は非同期の builder を持つため、parse() ではなく parseAsync() で実行し、
  // 例外ではなく Promise の拒否（rejects）としてエラーを確認する。
  it('should register new subcommand', async () => {
    const parser = yargs([]).command(newCommand).fail(false).locale('en');

    await expect(parser.parseAsync('new')).rejects.toThrow(
      'Not enough non-option arguments',
    );
  });
});
