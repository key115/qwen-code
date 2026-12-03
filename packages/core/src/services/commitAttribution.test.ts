/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

// 【補足】このファイルの役割: commitAttribution.ts の CommitAttributionService（AI と人間の
// 文字単位の貢献比率をファイルごとに記録し、コミット時に git notes 用ペイロードを作るシングルトン）と、
// 差分量を求める computeCharContribution() を検証するテスト。
// recordEdit() は packages/core/src/tools/edit.ts / write-file.ts などのツールから呼ばれ、
// generateNotePayload() はコミット時に git diff の結果（StagedFileInfo）と突き合わせて割合を出す。
// 主な検証観点:
//   1. 差分アルゴリズム（共通の接頭辞・接尾辞を除いた残りの長さ）
//   2. 外部編集・削除後の再作成で貢献を誤って累積しないこと
//   3. コミット時の検証（validateAgainst）で BOM/CRLF の差を無視すること
//   4. macOS の /var → /private/var のようなシンボリックリンクでも同じファイルと扱うこと
//   5. 壊れたスナップショットからの復元で状態を汚さないこと

// Stub `fs.realpathSync` so the symlink-aware tests below can simulate
// macOS-style `/var` ↔ `/private/var` mapping without needing a real
// symlink in the filesystem. Other tests don't touch realpath, so the
// pass-through default keeps them unaffected.
//
// 日本語
// fs.realpathSync をスタブ化し、下のシンボリックリンク関連テストで macOS 風の
// `/var` ↔ `/private/var` の対応を、実際のシンボリックリンクを作らずに再現できるようにする。
// 他のテストは realpath に依存しないため、既定では本物の実装をそのまま通す（pass-through）。
// 【補足】vi.importActual で本物の node:fs を取得し、realpathSync だけを「本物を呼ぶ vi.fn」に包んでいる。
// こうすると個別のテストで mockImplementation により挙動を差し替えられる。
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return { ...actual, realpathSync: vi.fn(actual.realpathSync) };
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CommitAttributionService,
  computeCharContribution,
  type AttributionSnapshot,
  type FileAttribution,
  type StagedFileInfo,
} from './commitAttribution.js';

// 【補足】コミット対象（git の staged）ファイル情報 StagedFileInfo を作るヘルパー。
// diffSizes はファイルごとの差分の大きさ（git diff --stat 由来の概算文字数）、
// deleted は削除ファイル、renamed は「旧パス → 新パス」の対応。省略時は空にする。
function makeStagedInfo(
  files: string[],
  diffSizes?: Record<string, number>,
  deleted?: string[],
  renamed?: Record<string, string>,
): StagedFileInfo {
  return {
    files,
    diffSizes: new Map(Object.entries(diffSizes ?? {})),
    deletedFiles: new Set(deleted ?? []),
    renamedFiles: new Map(Object.entries(renamed ?? {})),
  };
}

// 【補足】computeCharContribution(old, new) は、先頭と末尾の共通部分を取り除き、
// 残った「変化した部分」の長さ（旧・新のうち長いほう）を貢献文字数として返す。
// 例: 'Esc' → 'esc' は先頭 1 文字だけが変わるので 1、'abc' → 'xyz' は全置換なので 3。
describe('computeCharContribution', () => {
  it('should return new content length for file creation', () => {
    expect(computeCharContribution('', 'hello world')).toBe(11);
  });

  it('should return old content length for file deletion', () => {
    expect(computeCharContribution('hello world', '')).toBe(11);
  });

  it('should handle same-length replacement via prefix/suffix', () => {
    expect(computeCharContribution('Esc', 'esc')).toBe(1);
  });

  it('should handle insertion in the middle', () => {
    expect(computeCharContribution('ab', 'aXb')).toBe(1);
  });

  it('should handle deletion in the middle', () => {
    expect(computeCharContribution('aXb', 'ab')).toBe(1);
  });

  it('should handle complete replacement', () => {
    expect(computeCharContribution('abc', 'xyz')).toBe(3);
  });

  it('should return 0 for identical content', () => {
    expect(computeCharContribution('same', 'same')).toBe(0);
  });

  it('should handle multi-line changes', () => {
    const old = 'line1\nline2\nline3';
    const now = 'line1\nchanged\nline3';
    expect(computeCharContribution(old, now)).toBe(7); // "changed" > "line2" （長いほうの "changed" の 7 文字）
  });
});

describe('CommitAttributionService', () => {
  let service: CommitAttributionService;
  // 【補足】シングルトンなので、テスト間で状態が残らないよう毎回 resetInstance() してから取得し直す。
  beforeEach(() => {
    CommitAttributionService.resetInstance();
    service = CommitAttributionService.getInstance();
  });
  // 【補足】短く書くためのヘルパー群。attr は記録の取得、restore は既定値付きでスナップショットから復元、
  // fileState は FileAttribution（AI 貢献文字数・AI が新規作成したか・最後に AI が書いた内容のハッシュ）を作る。
  // `Partial<AttributionSnapshot>` は全プロパティを省略可能にした型で、上書きしたい項目だけ渡せる。
  const attr = (p: string) => service.getFileAttribution(p);
  const restore = (over: Partial<AttributionSnapshot>) =>
    service.restoreFromSnapshot({
      type: 'attribution-snapshot',
      surface: 'cli',
      fileStates: {},
      promptCount: 0,
      promptCountAtLastCommit: 0,
      ...over,
    });
  const fileState = (
    aiContribution: number,
    aiCreated: boolean,
    contentHash: string,
  ): FileAttribution => ({ aiContribution, aiCreated, contentHash });

  it('should return the same singleton instance', () => {
    const a = CommitAttributionService.getInstance();
    const b = CommitAttributionService.getInstance();
    expect(a).toBe(b);
  });

  // 【補足】oldContent が null（ファイルが存在しなかった）なら AI による新規作成として aiCreated=true。
  it('should track new file creation', () => {
    service.recordEdit('/project/src/file.ts', null, 'hello world');
    expect(attr('/project/src/file.ts')!.aiCreated).toBe(true);
    expect(attr('/project/src/file.ts')!.aiContribution).toBe(11);
  });

  // 【補足】空文字（既存の空ファイル）は null（存在しない）とは区別し、新規作成扱いにしない。
  it('should NOT treat empty existing file as new file creation', () => {
    service.recordEdit('/project/empty.ts', '', 'new content');
    expect(attr('/project/empty.ts')!.aiCreated).toBe(false);
    expect(attr('/project/empty.ts')!.aiContribution).toBe(11);
  });

  it('should track edits with prefix/suffix algorithm', () => {
    service.recordEdit('/project/f.ts', 'Hello World', 'Hello world');
    expect(attr('/project/f.ts')!.aiContribution).toBe(1);
  });

  // 【補足】同じファイルへの連続編集は貢献文字数を加算する（3 + 3 = 6）。
  it('should accumulate contributions across multiple edits', () => {
    service.recordEdit('/project/f.ts', 'aaa', 'bbb'); // 3
    service.recordEdit('/project/f.ts', 'bbb', 'bbbccc'); // 3
    expect(attr('/project/f.ts')!.aiContribution).toBe(6);
  });

  // Out-of-band mutation: if `oldContent` doesn't match the contentHash of
  // AI's previous write, the file changed externally in between; drop the
  // accumulator so AI work the user has since overwritten isn't credited.
  //
  // 日本語
  // 帯域外（out-of-band）の変更: oldContent が AI の前回書き込み時の contentHash と一致しなければ、
  // その間にファイルが外部で変更されたことになる。ユーザーが上書きしてしまった AI の作業を
  // 貢献として数えないよう、累積値を破棄する。
  it('should reset accumulator when oldContent diverges from AI last write', () => {
    service.recordEdit('/project/f.ts', 'abc', 'AI block of 100 chars padded');
    const after1 = attr('/project/f.ts')!;
    expect(after1.aiContribution).toBeGreaterThan(0);

    // The user paste-replaced the file in an external editor in between.
    // （その間にユーザーが外部エディタでファイル内容を貼り替えた想定）
    service.recordEdit('/project/f.ts', 'user paste replacement', 'final');
    // Bounded by the divergent edit alone, not accumulated on after1.
    // （after1 に加算されず、食い違った今回の編集分だけになる）
    expect(attr('/project/f.ts')!.aiContribution).toBeLessThan(
      after1.aiContribution,
    );
  });

  // Fresh-file lifetime: AI re-creating a previously tracked, since-deleted
  // path (oldContent === null: nothing on disk) starts a new lifetime; the
  // deleted file's chars must not carry over and double-count.
  //
  // 日本語
  // 新しいファイルとしての生存期間: 以前追跡していて削除済みのパスを AI が作り直した場合
  // （oldContent === null、つまりディスク上に何もない）は新しい生存期間として扱う。
  // 削除されたファイルの文字数を引き継いで二重計上してはいけない。
  it('should reset accumulator when re-creating a previously-tracked deleted file', () => {
    service.recordEdit('/project/foo.ts', null, 'A'.repeat(100));
    const after1 = attr('/project/foo.ts')!;
    expect(after1.aiContribution).toBe(100);
    expect(after1.aiCreated).toBe(true);

    // Deleted (e.g. `rm foo.ts`), then re-created with shorter content.
    // （例えば `rm foo.ts` で削除された後、より短い内容で作り直された）
    service.recordEdit('/project/foo.ts', null, 'short');
    const after2 = attr('/project/foo.ts')!;
    // Only the second write's chars (not 100 + 5); still a creation.
    // （100 + 5 ではなく 2 回目の書き込み分の 5 文字だけ。新規作成扱いも維持）
    expect(after2.aiContribution).toBe(5);
    expect(after2.aiCreated).toBe(true);
  });

  it('should NOT reset accumulator when oldContent matches AI last write', () => {
    service.recordEdit('/project/f.ts', 'abc', 'AI step one');
    const after1 = attr('/project/f.ts')!;
    // oldContent matches the post-first hash, so accumulation continues.
    // （oldContent が 1 回目の書き込み後のハッシュと一致するので、累積が続く）
    service.recordEdit('/project/f.ts', 'AI step one', 'AI step two final');
    expect(attr('/project/f.ts')!.aiContribution).toBeGreaterThan(
      after1.aiContribution,
    );
  });

  // validateAgainst runs at commit time and drops entries whose recorded
  // post-write hash doesn't match the supplied content: catches user edits
  // made entirely outside Edit/Write (no recordEdit, so the input-hash
  // check above couldn't see them).
  //
  // 日本語
  // validateAgainst はコミット時に実行され、記録済みの「書き込み後ハッシュ」が渡された内容と
  // 一致しないエントリを捨てる。Edit/Write ツールを一切通さずにユーザーが行った編集
  // （recordEdit が呼ばれないので、上の入力ハッシュによる検査では検出できない）を捕まえるためのもの。
  // 【補足】引数の getContent はパスを受け取ってコミット対象の内容（または null）を返すコールバック。
  describe('validateAgainst', () => {
    let tmpDir: string;
    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-validate-'));
    });
    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    // Writes `onDisk` to tmpDir/name and records AI creating it with `ai`.
    // （tmpDir/name に onDisk を実際に書き、AI が ai の内容で新規作成したと記録する。
    //   onDisk と ai を変えると「ディスク上の表現が AI の入力と異なる」状況を作れる）
    function tracked(name: string, ai: string, onDisk = ai) {
      const filePath = path.join(tmpDir, name);
      fs.writeFileSync(filePath, onDisk, 'utf-8');
      service.recordEdit(filePath, null, ai);
      return filePath;
    }

    // 【補足】コミット内容が AI の書いた内容と違えば、記録を捨てる（人間が書き換えたとみなす）。
    it('drops entries whose content has diverged', () => {
      const filePath = tracked('diverged.ts', 'AI wrote this');
      expect(attr(filePath)).toBeDefined();
      service.validateAgainst(() => 'human replaced this');
      expect(attr(filePath)).toBeUndefined();
    });

    it('keeps entries whose content matches', () => {
      const filePath = tracked('unchanged.ts', 'AI wrote this');
      service.validateAgainst(() => 'AI wrote this');
      expect(attr(filePath)).toBeDefined();
    });

    it('keeps entries when getContent returns null (no comparison signal)', () => {
      const filePath = tracked('no-comparison.ts', 'will be queried');
      // null = "no committed blob / unreadable / out-of-scope": keep it.
      // （null は「コミットされた内容がない／読めない／対象外」の意味。比較できないので残す）
      service.validateAgainst(() => null);
      expect(attr(filePath)).toBeDefined();
    });

    // BOM/CRLF normalisation: writeTextFile keeps the file's BOM and CRLF
    // choice regardless of AI's input string, so `git show` bytes can carry
    // a U+FEFF and CRLFs AI never wrote. The hash MUST canonicalise both
    // sides or every BOM/CRLF file is dropped on every commit.
    //
    // 日本語
    // BOM/CRLF の正規化: writeTextFile は AI が渡した文字列に関係なく、ファイル元々の BOM と
    // 改行コード（CRLF）を維持する。そのため `git show` で得るバイト列には、AI が書いていない
    // U+FEFF（BOM）や CRLF が含まれ得る。ハッシュは両側を正規化しなければならず、
    // そうしないと BOM/CRLF を含むファイルはコミットのたびに必ず記録が捨てられてしまう。
    it('keeps entries when on-disk content has BOM but AI input did not', () => {
      // writeTextFile kept the BOM from the previous file version.
      // （writeTextFile が以前のファイルの BOM を残した想定。下の文字列の先頭に不可視の BOM がある）
      const onDiskWithBom = '﻿export const foo = 42;';
      const filePath = tracked(
        'bom.ts',
        'export const foo = 42;',
        onDiskWithBom,
      );
      service.validateAgainst(() => onDiskWithBom);
      expect(attr(filePath)).toBeDefined();
    });

    it('keeps entries when on-disk uses CRLF but AI input used LF', () => {
      const onDiskCrlf = 'line one\r\nline two\r\n';
      const filePath = tracked('crlf.ts', 'line one\nline two\n', onDiskCrlf);
      service.validateAgainst(() => onDiskCrlf);
      expect(attr(filePath)).toBeDefined();
    });

    // The most common case: a Windows-edited file the model returned in
    // unix form (BOM + CRLF on disk, plain LF and no BOM from AI).
    //
    // 日本語
    // 最もよくあるケース: Windows で編集されたファイルを、モデルが Unix 形式で返した場合
    // （ディスク上は BOM + CRLF、AI からは BOM なしの LF のみ）。
    it('keeps entries when on-disk has BOM AND CRLF, AI input had neither', () => {
      const onDisk = '﻿foo\r\nbar\r\n';
      const filePath = tracked('bom-crlf.ts', 'foo\nbar\n', onDisk);
      service.validateAgainst(() => onDisk);
      expect(attr(filePath)).toBeDefined();
    });

    // Legacy snapshot from before contentHash existed: empty contentHash
    // means no baseline to tell stale from fresh, so keep the entry even if
    // the reader returns different content.
    //
    // 日本語
    // contentHash 導入前の旧スナップショット: contentHash が空なので古いか新しいかを判断する基準がない。
    // そのため読み取った内容が異なっていてもエントリを残す。
    it('skips entries with empty contentHash (legacy snapshot)', () => {
      restore({ fileStates: { '/legacy.ts': fileState(50, false, '') } });
      service.validateAgainst(() => 'totally different');
      expect(attr('/legacy.ts')).toBeDefined();
    });

    // recordEdit canonicalises via realpathSync; after the leaf is unlinked
    // realpath throws, so realpathOrSelf canonicalises the parent and
    // rejoins the basename, keeping macOS /var ↔ /private/var lookups
    // working post-deletion.
    //
    // 日本語
    // recordEdit は realpathSync でパスを正規化する。末端のファイルが削除されると realpath は
    // 例外を投げるので、realpathOrSelf は親ディレクトリを正規化してからファイル名を結合し直す。
    // これにより、削除後でも macOS の /var ↔ /private/var の検索が機能し続ける。
    it('keeps deleted-file entries reachable via the original path', () => {
      const filePath = tracked('deleted.ts', 'will be deleted');
      fs.unlinkSync(filePath);
      expect(attr(filePath)).toBeDefined();
    });
  });

  it('should save session baseline on first edit', () => {
    service.recordEdit('/project/f.ts', 'original content', 'new content');
    // Baseline was saved from oldContent; verified indirectly: after clear,
    // it is gone.
    //
    // 日本語
    // ベースラインは oldContent から保存される。直接は見えないので、clear 後に
    // 何も残っていないことで間接的に確認する。
    service.clearAttributions();
    expect(service.hasAttributions()).toBe(false);
  });

  // 【補足】getFileAttribution() は内部状態のコピー（防御的コピー）を返すので、
  // 戻り値を書き換えても内部の値は変わらないこと（Java で不変なコピーを返すのと同じ考え方）。
  it('should return defensive copies', () => {
    service.recordEdit('/project/f.ts', null, 'content');
    attr('/project/f.ts')!.aiContribution = 99999;
    expect(attr('/project/f.ts')!.aiContribution).not.toBe(99999);
  });

  // 【補足】プロンプト数のカウント。総数と「前回コミット以降の数」を別々に持ち、
  // コミット成功時（clearAttributions(true)）だけ後者をリセットする。
  describe('prompt counting', () => {
    it('should track prompt counts', () => {
      expect(service.getPromptCount()).toBe(0);

      service.incrementPromptCount();
      service.incrementPromptCount();
      service.incrementPromptCount();

      expect(service.getPromptCount()).toBe(3);
      expect(service.getPromptsSinceLastCommit()).toBe(3);
    });

    it('should reset prompts-since-commit counter on successful clear', () => {
      service.incrementPromptCount();
      service.incrementPromptCount();
      service.clearAttributions(true);

      expect(service.getPromptCount()).toBe(2);
      expect(service.getPromptsSinceLastCommit()).toBe(0);
    });

    it('should NOT reset prompts-since-commit on failed clear', () => {
      service.incrementPromptCount();
      service.incrementPromptCount();
      service.recordEdit('/project/f.ts', null, 'x');
      service.clearAttributions(false);

      // File data cleared, but prompt counter preserved
      // （ファイル単位の記録は消えるが、プロンプト数はコミット失敗なので維持される）
      expect(service.hasAttributions()).toBe(false);
      expect(service.getPromptCount()).toBe(2);
      expect(service.getPromptsSinceLastCommit()).toBe(2);
    });
  });

  // 【補足】surface はどの利用面（cli/ide/api/sdk）から使われたかを表す。テスト環境では 'cli'。
  describe('surface tracking', () => {
    it('should default to cli surface', () => {
      expect(service.getSurface()).toBe('cli');
    });
  });

  // 【補足】セッション永続化のため、状態をスナップショットに書き出して別インスタンスで復元できること。
  describe('snapshot / restore', () => {
    it('should serialize and restore state', () => {
      service.recordEdit('/project/f.ts', null, 'hello');
      service.incrementPromptCount();
      service.incrementPromptCount();

      const snapshot = service.toSnapshot();
      expect(snapshot.type).toBe('attribution-snapshot');
      expect(snapshot.promptCount).toBe(2);
      expect(Object.keys(snapshot.fileStates)).toHaveLength(1);

      // Restore into a fresh instance
      // （新しいインスタンスに復元する）
      CommitAttributionService.resetInstance();
      const restored = CommitAttributionService.getInstance();
      restored.restoreFromSnapshot(snapshot);

      expect(restored.getPromptCount()).toBe(2);
      expect(restored.getFileAttribution('/project/f.ts')!.aiContribution).toBe(
        5,
      );
    });
  });

  // 【補足】generateNotePayload() はコミット時に git notes に書く JSON を作る。
  // AI 貢献文字数と git diff の差分量から、ファイル別・全体の AI 割合を計算する。
  describe('generateNotePayload', () => {
    // 【補足】main.ts は AI 200 / 差分 400 で 50%、human.ts は 0%、全体は 200 / 600 ≒ 33%。
    it('should compute real AI/human percentages', () => {
      service.recordEdit('/project/src/main.ts', '', 'x'.repeat(200));

      const staged = makeStagedInfo(['src/main.ts', 'src/human.ts'], {
        'src/main.ts': 400,
        'src/human.ts': 200,
      });
      const note = service.generateNotePayload(
        staged,
        '/project',
        'Qwen-Coder',
      );

      expect(note.files['src/main.ts']!.percent).toBe(50);
      expect(note.files['src/human.ts']!.percent).toBe(0);
      expect(note.summary.aiPercent).toBe(33);
      expect(note.summary.surfaces).toContain('cli');
      expect(note.surfaceBreakdown['cli']).toBeDefined();
    });

    // 【補足】package-lock.json や dist/ のような自動生成ファイルは割合計算から除外し、別枠で列挙する。
    it('should exclude generated files', () => {
      service.recordEdit('/project/src/main.ts', null, 'code');

      const staged = makeStagedInfo(
        ['src/main.ts', 'package-lock.json', 'dist/bundle.js'],
        {
          'src/main.ts': 100,
          'package-lock.json': 50000,
          'dist/bundle.js': 30000,
        },
      );

      const note = service.generateNotePayload(staged, '/project');
      expect(Object.keys(note.files)).toHaveLength(1);
      expect(note.excludedGenerated).toContain('package-lock.json');
      expect(note.excludedGenerated).toContain('dist/bundle.js');
    });

    it('should include promptCount', () => {
      service.recordEdit('/project/f.ts', null, 'code');
      service.incrementPromptCount();
      service.incrementPromptCount();

      const staged = makeStagedInfo(['f.ts'], { 'f.ts': 100 });
      const note = service.generateNotePayload(staged, '/project');
      expect(note.promptCount).toBe(2);
    });

    // 【補足】generator 欄に内部モデル名（qwen-72b など）を出さず 'Qwen-Coder' に置き換える。
    // それ以外の名前（独自エージェント名）はそのまま出す。
    it('should sanitize internal model codenames', () => {
      service.recordEdit('/project/f.ts', null, 'x');
      const staged = makeStagedInfo(['f.ts'], { 'f.ts': 10 });
      const generator = (model: string) =>
        service.generateNotePayload(staged, '/project', model).generator;

      expect(generator('qwen-72b')).toBe('Qwen-Coder');
      expect(generator('CustomAgent')).toBe('CustomAgent');
    });

    // AI chars count actual characters, but diffSize comes from `git diff
    // --stat` (~40 chars per changed line), so long-line edits leave aiChars
    // large while humanChars snaps to 0: aiChars + humanChars would exceed
    // the committed change magnitude without clamping.
    //
    // 日本語
    // AI の文字数は実際の文字数を数えるが、diffSize は `git diff --stat` 由来
    // （変更行あたり約 40 文字の概算）である。そのため長い行の編集では aiChars が大きいまま
    // humanChars が 0 に張り付き、上限で切り詰め（clamp）しないと aiChars + humanChars が
    // コミットの実際の変更量を超えてしまう。
    it('should clamp aiChars to diffSize so totals stay consistent', () => {
      // Big AI edit but small reported diff (one long-line change).
      // （AI の編集は大きいが、報告された差分は小さい＝長い 1 行の変更）
      service.recordEdit('/project/src/big.ts', '', 'x'.repeat(1000));

      const staged = makeStagedInfo(['src/big.ts'], { 'src/big.ts': 40 });
      const note = service.generateNotePayload(staged, '/project');

      const detail = note.files['src/big.ts']!;
      expect(detail.aiChars).toBe(40);
      expect(detail.humanChars).toBe(0);
      // aiChars + humanChars now equals the reported diff size.
      // （aiChars + humanChars が報告された差分量と一致するようになった）
      expect(detail.aiChars + detail.humanChars).toBe(40);
      expect(note.summary.aiChars).toBe(40);
    });
  });

  // Paths are realpath'd at every entry/exit point so symlinked and
  // canonical forms collapse to one entry. On macOS (`/var` →
  // `/private/var`) edit.ts may record one form while git rev-parse reports
  // the other; without canonicalisation the lookup never matches and AI
  // attribution silently zeroes out.
  //
  // 日本語
  // パスは入口・出口のすべてで realpath により正規化され、シンボリックリンク経由の形と正規の形が
  // 1 つのエントリにまとまる。macOS（`/var` → `/private/var`）では edit.ts が一方の形で記録し、
  // git rev-parse がもう一方の形を返すことがある。正規化しないと検索が一致せず、
  // AI の貢献が知らないうちに 0 になってしまう。
  describe('symlink-aware path canonicalisation', () => {
    beforeEach(() => {
      // Map /var/... to /private/var/... (the macOS-ism); pass others through.
      // （macOS 特有の /var/... → /private/var/... の変換を再現し、それ以外はそのまま返す）
      vi.mocked(fs.realpathSync).mockImplementation(((input: unknown) => {
        const s = String(input);
        if (s.startsWith('/var/')) return s.replace('/var/', '/private/var/');
        if (s === '/var') return '/private/var';
        return s;
      }) as unknown as typeof fs.realpathSync);
    });
    afterEach(() => {
      vi.mocked(fs.realpathSync).mockReset();
    });

    it('records and looks up under the canonical path', () => {
      service.recordEdit('/var/repo/src/main.ts', '', 'x'.repeat(50));
      // Either form works: both write and read are canonicalised.
      // （書き込み・読み出しの両方が正規化されるので、どちらの形でも見つかる）
      expect(attr('/var/repo/src/main.ts')).toBeDefined();
      expect(attr('/private/var/repo/src/main.ts')).toBeDefined();
    });

    it('matches diff paths when baseDir is the symlinked form', () => {
      service.recordEdit('/var/repo/src/main.ts', '', 'x'.repeat(80));

      // The loop canonicalises the symlinked baseDir before computing
      // path.relative against the (already-canonical) keys.
      //
      // 日本語
      // ループ内で、シンボリックリンク形式の baseDir を正規化してから、
      // （すでに正規化済みの）キーとの path.relative を計算する。
      const staged = makeStagedInfo(['src/main.ts'], { 'src/main.ts': 80 });
      const note = service.generateNotePayload(staged, '/var/repo');

      expect(note.files['src/main.ts']!.aiChars).toBe(80);
      expect(note.files['src/main.ts']!.percent).toBe(100);
    });

    it('clearAttributedFiles deletes by canonical key without realpath-ing the leaf', () => {
      service.recordEdit('/var/repo/src/deleted.ts', '', 'will be removed');
      expect(attr('/var/repo/src/deleted.ts')).toBeDefined();

      // Callers compose paths against a canonical baseDir (as
      // attachCommitAttribution does), so the leaf needn't exist.
      //
      // 日本語
      // 呼び出し側は（attachCommitAttribution と同様に）正規化済みの baseDir からパスを組み立てるので、
      // 末端のファイルが存在しなくてもよい（削除済みファイルの記録も消せる）。
      service.clearAttributedFiles(
        new Set(['/private/var/repo/src/deleted.ts']),
      );
      expect(attr('/var/repo/src/deleted.ts')).toBeUndefined();
    });

    // 【補足】コミットに含まれるリネーム（old.ts → new.ts）を反映し、記録を新パスへ移してから
    // ペイロードを作ること。'renamed content' は 15 文字、差分 80 に対して 15/80 ≒ 19%。
    it('moves attribution across committed renames before payload generation', () => {
      service.recordEdit('/var/repo/src/old.ts', '', 'renamed content');

      service.applyCommittedRenames(
        new Map([['src/old.ts', 'src/new.ts']]),
        '/private/var/repo',
      );

      expect(attr('/var/repo/src/old.ts')).toBeUndefined();
      expect(attr('/var/repo/src/new.ts')).toBeDefined();

      const staged = makeStagedInfo(['src/new.ts'], { 'src/new.ts': 80 }, [], {
        'src/old.ts': 'src/new.ts',
      });
      const note = service.generateNotePayload(staged, '/var/repo');
      expect(note.files['src/new.ts']!.aiChars).toBe(15);
      expect(note.files['src/new.ts']!.percent).toBe(19);
    });

    // 【補足】リネーム先にすでに記録がある場合は上書きせず、両方の貢献文字数を合算する。
    it('merges old-path attribution into an existing destination entry', () => {
      service.recordEdit('/var/repo/src/old.ts', '', 'old ai text');
      service.recordEdit('/var/repo/src/new.ts', '', 'new ai text');

      service.applyCommittedRenames(
        new Map([['src/old.ts', 'src/new.ts']]),
        '/private/var/repo',
      );

      expect(attr('/var/repo/src/new.ts')!.aiContribution).toBe(
        'old ai text'.length + 'new ai text'.length,
      );
      expect(attr('/var/repo/src/old.ts')).toBeUndefined();
    });

    it('canonicalises keys on snapshot restore', () => {
      // Snapshots written before the canonicalisation fix could carry either
      // form; restore normalises to canonical, so the canonical lookup works.
      //
      // 日本語
      // 正規化の修正前に書かれたスナップショットはどちらの形も含み得る。
      // 復元時に正規の形へ揃えるので、正規パスでの検索が機能する。
      restore({
        fileStates: { '/var/repo/src/legacy.ts': fileState(99, false, '') },
      });
      expect(attr('/private/var/repo/src/legacy.ts')!.aiContribution).toBe(99);
    });

    // A snapshot straddling the canonicalisation fix can carry both forms of
    // one file; once realpathOrSelf normalises them a plain `set()` would
    // let the second overwrite the first's aiContribution. Merge instead.
    //
    // 日本語
    // 正規化の修正をまたいだスナップショットには、同じファイルの両方の形が含まれることがある。
    // realpathOrSelf で正規化すると同じキーになるため、単純な `set()` では 2 つ目が
    // 1 つ目の aiContribution を上書きしてしまう。代わりに合算する。
    it('merges duplicate entries collapsed by canonicalisation', () => {
      restore({
        fileStates: {
          '/var/repo/src/dup.ts': fileState(30, false, 'old'),
          '/private/var/repo/src/dup.ts': fileState(70, true, 'new'),
        },
      });

      const restored = attr('/private/var/repo/src/dup.ts')!;
      expect(restored.aiContribution).toBe(100);
      // aiCreated is OR'd: any form carrying true wins.
      // （aiCreated は論理和: どちらかが true なら true）
      expect(restored.aiCreated).toBe(true);
    });

    // A corrupted snapshot with promptCountAtLastCommit > promptCount would
    // surface a negative getPromptsSinceLastCommit() and a "(-3)-shotted"
    // trailer in PR text.
    //
    // 日本語
    // promptCountAtLastCommit > promptCount となった壊れたスナップショットでは、
    // getPromptsSinceLastCommit() が負になり、PR 本文に "(-3)-shotted" のような
    // 末尾表記（trailer）が出てしまう。そのため復元時に上限を promptCount に切り詰める。
    it('clamps promptCountAtLastCommit to promptCount on restore', () => {
      restore({ promptCount: 5, promptCountAtLastCommit: 99 });
      expect(service.getPromptsSinceLastCommit()).toBe(0);
    });

    // `surface` lands verbatim in the git-notes payload and is a Map key;
    // non-strings would coerce to `[object Object]` etc. Fall back to the
    // current client surface.
    //
    // 日本語
    // `surface` は git notes のペイロードにそのまま書かれ、Map のキーにもなる。
    // 文字列以外だと `[object Object]` などに変換されてしまうので、現在のクライアントの surface に戻す。
    // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
    // 各行が 1 テストになり、%s に 1 列目のラベルが入る。
    it.each([
      ['object', { foo: 'bar' }],
      ['number', 42],
      ['null', null],
      ['empty string', ''],
    ])(
      'falls back to client surface when snapshot.surface is non-string (%s)',
      (_label, badValue) => {
        restore({ surface: badValue as unknown as string });
        // getClientSurface() returns 'cli' in tests (no env var set).
        // （テストでは環境変数が未設定なので getClientSurface() は 'cli' を返す）
        expect(service.getSurface()).toBe('cli');
      },
    );

    // Envelope-level corruption: a wrong `type` discriminator or non-object
    // top level must reset to a clean state instead of polluting
    // fileAttributions. The resume-time caller casts `unknown` to
    // AttributionSnapshot, so the runtime value could be anything.
    //
    // 日本語
    // 外枠（envelope）レベルの破損: `type` の判別子が違う、あるいはトップレベルがオブジェクトでない場合は、
    // fileAttributions を汚さずにまっさらな状態へリセットしなければならない。
    // 再開時の呼び出し側は `unknown` を AttributionSnapshot にキャストしているだけなので、
    // 実行時の値は何でもあり得る（TypeScript の型は実行時には検査されない）。
    it.each([
      ['null', null],
      ['array', []],
      ['string', 'snapshot'],
      ['number', 42],
      ['wrong type discriminator', { type: 'something-else' }],
      ['missing type', { fileStates: {} }],
    ])(
      'resets to fresh state when snapshot envelope is malformed (%s)',
      (_label, badPayload) => {
        // Seed pre-existing state to confirm the reset clears it.
        // （リセットで消えることを確かめるため、事前に状態を作っておく）
        service.recordEdit('/project/preexisting.ts', null, 'hello');
        expect(attr('/project/preexisting.ts')).toBeDefined();

        service.restoreFromSnapshot(
          badPayload as unknown as AttributionSnapshot,
        );
        expect(attr('/project/preexisting.ts')).toBeUndefined();
        expect(service.getSurface()).toBe('cli');
        expect(service.getPromptsSinceLastCommit()).toBe(0);
      },
    );

    // `fileStates` must be a plain object; Object.entries would otherwise
    // iterate an array's [index, value] pairs and seed numeric-string keys.
    //
    // 日本語
    // `fileStates` は素のオブジェクトでなければならない。配列だと Object.entries が
    // [インデックス, 値] の組を列挙し、'0' のような数字文字列のキーを登録してしまう。
    it.each([
      ['array', []],
      ['string', 'oops'],
      ['number', 42],
      ['null', null],
    ])(
      'ignores non-object fileStates (%s) without polluting attribution map',
      (_label, badFileStates) => {
        restore({
          fileStates: badFileStates as unknown as Record<
            string,
            FileAttribution
          >,
        });
        expect(service.hasAttributions()).toBe(false);
      },
    );
  });
});
