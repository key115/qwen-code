/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import {
  HostPublisher,
  tokenizeCommand,
  type RunCommand,
} from './host-publisher.js';

// 【補足】このファイルの役割: host-publisher.ts のテスト。HostPublisher は、ユーザーが設定した
// アップロードコマンド（例: aws s3 cp {file} s3://.../{key}）を子プロセスで実行してアーティファクトを公開する。
// 実際のコマンドは実行せず、RunCommand（コマンド実行関数）を差し替えて、渡された引数や
// 一時ファイルの中身・後始末を検証する（依存性注入: DI によるテスト）。
// tokenizeCommand はコマンド文字列をシェルを使わずに引数配列へ分割する関数で、
// シェル経由で実行しないことでコマンド注入（command injection）を防ぐ設計の要。

// 【補足】コマンド文字列を引数配列に分割する処理の検証: 空白区切り、引用符（" と '）の扱い、
// 連続空白の圧縮、閉じていない引用符をエラーにすること。
describe('tokenizeCommand', () => {
  it('splits on whitespace', () => {
    expect(tokenizeCommand('aws s3 cp {file} s3://b/{key}')).toEqual([
      'aws',
      's3',
      'cp',
      '{file}',
      's3://b/{key}',
    ]);
  });
  it('honors double and single quotes', () => {
    expect(tokenizeCommand(`scp "{file}" 'user@h:/var/www/{key}'`)).toEqual([
      'scp',
      '{file}',
      'user@h:/var/www/{key}',
    ]);
  });
  it('collapses repeated whitespace', () => {
    expect(tokenizeCommand('a   b\t c')).toEqual(['a', 'b', 'c']);
  });
  it('throws on an unterminated quote', () => {
    expect(() => tokenizeCommand('cp "{file}')).toThrow(/unterminated/i);
  });
});

describe('HostPublisher', () => {
  const input = { id: 'deadbeef', title: 'T', html: '<p>hello</p>' };

  // 【補足】RunCommand のモックで実行コマンドと引数、一時ファイルの中身を記録（captured）し、
  // {file} が実在する一時 .html ファイルのパスに、{key} がオブジェクトキー
  // （既定の接頭辞 artifacts/<id>/index.html）に置換されること、URL テンプレートから公開 URL が作られることを確認する。
  it('uploads via the command and returns the templated url', async () => {
    let captured:
      | { command: string; args: string[]; content: string }
      | undefined;
    const run: RunCommand = async (command, args) => {
      const filePath = args.find((a) => a.endsWith('.html'))!;
      captured = {
        command,
        args,
        content: await fs.readFile(filePath, 'utf8'),
      };
    };
    const pub = new HostPublisher(
      {
        uploadCommand:
          'aws s3 cp {file} s3://bkt/{key} --content-type text/html',
        urlTemplate: 'https://bkt.example.com/{key}',
      },
      run,
    );

    const res = await pub.publish(input);

    expect(res.id).toBe('deadbeef');
    expect(res.url).toBe(
      'https://bkt.example.com/artifacts/deadbeef/index.html',
    );
    expect(captured?.command).toBe('aws');
    // {file} substituted with a real temp path, {key} with the object key.
    // {file} は実在する一時ファイルのパスに、{key} はオブジェクトキーに置換される。
    expect(captured?.args).toContain('s3://bkt/artifacts/deadbeef/index.html');
    expect(captured?.args.some((a) => a.endsWith('.html'))).toBe(true);
    expect(captured?.content).toBe('<p>hello</p>');
  });

  // 【補足】アップロード成功後に一時ファイルが削除されていること（fs.access が失敗する＝存在しない）。
  it('removes the temp file after a successful upload', async () => {
    let filePath = '';
    const run: RunCommand = async (_c, args) => {
      filePath = args.find((a) => a.endsWith('.html'))!;
    };
    await new HostPublisher(
      { uploadCommand: 'up {file} {key}', urlTemplate: 'https://h/{key}' },
      run,
    ).publish(input);
    await expect(fs.access(filePath)).rejects.toThrow();
  });

  // 【補足】同じアーティファクトを続けて公開しても毎回別の一時ファイルを使うこと。
  // 同じパスを使い回すと、並行実行時に別のアップロードの内容と混ざる恐れがあるため。
  it('uses a unique temp file for each upload of the same artifact', async () => {
    const filePaths: string[] = [];
    const run: RunCommand = async (_c, args) => {
      filePaths.push(args.find((a) => a.endsWith('.html'))!);
    };
    const pub = new HostPublisher(
      { uploadCommand: 'up {file} {key}', urlTemplate: 'https://h/{key}' },
      run,
    );

    await pub.publish(input);
    await pub.publish(input);

    expect(filePaths[0]).not.toBe(filePaths[1]);
  });

  // 【補足】URL テンプレートの検証。{key} が無いと全アーティファクトが同じ URL になってしまい、
  // {file}（ローカルの一時パス）を含むと無意味かつローカルパスが外部に漏れるため、どちらも拒否する。
  // どちらの場合もコマンドを実行する前に失敗すること（run が呼ばれない）を確認している。
  // vi.fn<RunCommand>(...) はジェネリクスでモック関数に RunCommand の型を付けている。
  it('rejects urlTemplate without the key placeholder', async () => {
    const run = vi.fn<RunCommand>(async () => {});
    await expect(
      new HostPublisher(
        { uploadCommand: 'up {file} {key}', urlTemplate: 'https://h/static' },
        run,
      ).publish(input),
    ).rejects.toThrow(/\{key\}/i);
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects urlTemplate with the file placeholder', async () => {
    const run = vi.fn<RunCommand>(async () => {});
    await expect(
      new HostPublisher(
        {
          uploadCommand: 'up {file} {key}',
          urlTemplate: 'https://h/{key}?src={file}',
        },
        run,
      ).publish(input),
    ).rejects.toThrow(/\{file\}/i);
    expect(run).not.toHaveBeenCalled();
  });

  // 【補足】keyPrefix の前後のスラッシュを取り除いてからキーを組み立てること（'/pages/' → 'pages/<id>/index.html'）。
  it('honors a custom keyPrefix and strips surrounding slashes', async () => {
    const run = vi.fn<RunCommand>(async () => {});
    const res = await new HostPublisher(
      {
        uploadCommand: 'up {file} {key}',
        urlTemplate: 'https://h/{key}',
        keyPrefix: '/pages/',
      },
      run,
    ).publish(input);
    expect(res.url).toBe('https://h/pages/deadbeef/index.html');
  });

  // 【補足】アップロードコマンドが失敗したらそのエラーを呼び出し元へ伝え、それでも一時ファイルは削除すること
  // （try/finally による後始末の確認）。
  it('propagates upload failure and still cleans up the temp file', async () => {
    let filePath = '';
    const run: RunCommand = async (_c, args) => {
      filePath = args.find((a) => a.endsWith('.html'))!;
      throw new Error('boom');
    };
    const pub = new HostPublisher(
      { uploadCommand: 'up {file} {key}', urlTemplate: 'https://h/{key}' },
      run,
    );
    await expect(pub.publish(input)).rejects.toThrow(/boom/);
    await expect(fs.access(filePath)).rejects.toThrow();
  });

  // 【補足】設定ミスの一覧: uploadCommand が空、urlTemplate が空、コマンドに {file} / {key} が無い、
  // keyPrefix が '/' だけ・空白を含む。いずれもどの設定項目が悪いか分かるメッセージで失敗し、
  // コマンドは実行されないこと。テスト名の %# は it.each の行番号（インデックス）に置き換わる。
  it.each([
    [{ uploadCommand: '', urlTemplate: 'https://h/{key}' }, /uploadCommand/i],
    [{ uploadCommand: 'up {file}', urlTemplate: '' }, /urlTemplate/i],
    [
      { uploadCommand: 'up nofile', urlTemplate: 'https://h/{key}' },
      /\{file\}/i,
    ],
    [
      { uploadCommand: 'up {file}', urlTemplate: 'https://h/{key}' },
      /\{key\}/i,
    ],
    [
      {
        uploadCommand: 'up {file} {key}',
        urlTemplate: 'https://h/{key}',
        keyPrefix: '/',
      },
      /keyPrefix/i,
    ],
    [
      {
        uploadCommand: 'up {file} {key}',
        urlTemplate: 'https://h/{key}',
        keyPrefix: 'bad prefix',
      },
      /keyPrefix/i,
    ],
  ])('rejects misconfiguration %#', async (config, re) => {
    const run = vi.fn<RunCommand>(async () => {});
    await expect(new HostPublisher(config, run).publish(input)).rejects.toThrow(
      re,
    );
    expect(run).not.toHaveBeenCalled();
  });
});
