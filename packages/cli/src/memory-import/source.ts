/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 他のエージェント（OpenAI Codex）のメモリーフォルダー
// （MEMORY.md / memory_summary.md / rollout_summaries/*.md）を Qwen Code のメモリーへ取り込む
// 「メモリーインポート」機能の入力側。主に次の 3 つを担う:
//   1. validateSource(): 外部から渡されたソース集合（JSON）の形・パス・サイズ上限を検証する
//   2. previewSource(): Markdown を見出し単位の「セクション」に分割し、ユーザー/プロジェクトの
//      推奨スコープ、グループ、モデル呼び出し量の見積もりを含むプレビューを作る（LLM は呼ばない）
//   3. readLocalSource(): ローカルディレクトリから安全に（シンボリックリンク拒否・上限付きで）読み込む
// 呼び出し元: packages/cli/src/commands/memory.ts（`qwen memory import` コマンド）、
// packages/cli/src/serve/memory-import.ts（daemon の /workspaces/:workspace/memory/import ルート）、
// ./service.ts（submit 時に previewSource() で再計算してダイジェスト照合する）。
// 入力は信頼できない外部データとして扱われるため、上限値・パス検証・パーサー負荷制限が多い。

import { estimateMemoryImport } from '@qwen-code/qwen-code-core/memory/import-budget.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { unified } from 'unified';
import remarkParse from 'remark-parse';

// 【補足】リクエスト内容が不正（ユーザー側の誤り）であることを表すエラー型。
// serve/memory-import.ts ではこの型を instanceof で判定し、'memory_import_rejected'（クライアントエラー）
// として返し、それ以外の内部エラー（'memory_import_failed'）と区別する。
export class MemoryImportRequestError extends Error {}

// 【補足】入力サイズ・複雑さの上限。`as const` を付けると各値がリテラル型・readonly になり
// （Java の static final 定数群に近い）、誤って書き換えられない。
//   files: ファイル数 / fileBytes: 1 ファイル 512KiB / totalBytes: 合計 8MiB /
//   sectionBytes: 1 セクション 64KiB（超えると選択不可） / headings: 見出し総数 /
//   markdownLines・inlineMarkers: Markdown パーサーの計算量を抑えるための行数・記号数の上限
export const IMPORT_LIMITS = {
  files: 256,
  fileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024,
  sectionBytes: 64 * 1024,
  headings: 4096,
  markdownLines: 16_384,
  inlineMarkers: 4096,
} as const;
// 【補足】ソース集合内の 1 ファイル。path はメモリーフォルダーからの相対パス（'/' 区切り）。
export interface ImportSourceFile {
  path: string;
  content: string;
}
// 【補足】インポート元全体。`version: 1` や `source: 'codex'` はリテラル型で、その値以外を
// 型レベルで許さない（将来のフォーマット追加に備えた判別用フィールド）。
export interface ImportSource {
  version: 1;
  source: 'codex';
  files: ImportSourceFile[];
}
// 【補足】プレビューで切り出した 1 セクション（見出し区切りの塊）。
//   id: パス + 内容の SHA-256（内容が同じなら同じ ID）/ groupId: スコープ + 元プロジェクトのハッシュ
//   content: 祖先見出しの前置きを連結した本文 / references: 本文中の rollout_summaries 参照
//   suggestedScope: 推奨取り込み先（user=ユーザー全体, project=特定プロジェクト, unassigned=要手動指定）
//   sourceProject: Codex 側の作業ディレクトリ（cwd）ヒント / reason: その推奨の理由（UI 表示用）
//   selectable: sectionBytes 以下なら選択可能
export interface ImportSection {
  id: string;
  groupId: string;
  title: string;
  path: string;
  line: number;
  content: string;
  references: string[];
  suggestedScope: 'user' | 'project' | 'unassigned';
  sourceProject?: string;
  reason: string;
  selectable: boolean;
}
// 【補足】previewSource() の戻り値。digest はソース全体（正規化済み）のハッシュで、クライアントが
// ソースの同一性を識別するための値【推測】（service.ts の submit() はこの値を照合せず、
// ソースから previewSource() を再計算してセクション ID で選択を検証する）。
// groups はスコープごとのまとまりと、そのグループ単体での見積もり。
// `ImportSection['suggestedScope']` はインデックスアクセス型（他の型のプロパティ型を参照する構文）、
// `ReturnType<typeof f>` は関数 f の戻り値型を取り出すユーティリティ型。
export interface ImportPreview {
  version: 1;
  kind: 'preview';
  digest: string;
  groups: Array<{
    id: string;
    scope: ImportSection['suggestedScope'];
    sourceProject?: string;
    sectionIds: string[];
    estimate: ReturnType<typeof estimateMemoryImport>;
  }>;
  sections: ImportSection[];
  warnings: string[];
  estimate: ReturnType<typeof estimateMemoryImport>;
}
// 【補足】文字列の SHA-256 ハッシュ（16 進）。セクション ID・グループ ID・ソースダイジェストに使う。
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
// 【補足】「null でも配列でもないオブジェクト」かを判定する型ガード。JSON 由来の unknown 値を
// 安全にプロパティアクセスできる型へ絞り込む。
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
// 【補足】ソース内のファイルパスとして許可するかを判定する（パストラバーサル対策）。条件:
//   - 512 文字以下、バックスラッシュや制御文字（\p{Cc}）を含まない
//   - 絶対パス（'/' 始まり、'C:' のようなドライブ指定）でない
//   - 空要素・'.'・'..' を含まない
//   - MEMORY.md / memory_summary.md、または rollout_summaries/<英数字._->.md のいずれか
export function validSourcePath(value: string): boolean {
  return (
    value.length <= 512 &&
    !/[\\\p{Cc}]/u.test(value) &&
    !value.startsWith('/') &&
    !/^[a-z]:/i.test(value) &&
    value
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..') &&
    (/^(?:MEMORY|memory_summary)\.md$/.test(value) ||
      // Keep in lockstep with the rollout reference discovery regex below:
      // a name outside this class is admitted but never discovered.
      // 下にある rollout 参照の検出用正規表現と常に揃えておくこと。
      // （両者がずれると）検出側の文字クラス外の名前は、ここで受け入れられても参照として検出されなくなる。
      /^rollout_summaries\/[\w.-]+\.md$/.test(value))
  );
}
// 【補足】unknown な入力（daemon の HTTP リクエストボディ、またはローカル読み込み結果）を検証して
// ImportSource に正規化する。チェック内容:
//   1. version=1・source='codex'・files が 1〜IMPORT_LIMITS.files 件の配列
//   2. 各ファイルのパスが validSourcePath() を満たし、content が NUL 文字を含まない文字列
//   3. 1 ファイル・合計のバイト数上限、パスの重複（大文字小文字を区別しない＝大小無視の FS 対策）
//   4. MEMORY.md か memory_summary.md の少なくとも一方を含む
// 戻り値はパス順にソートされるので、同じ内容なら同じダイジェストになる（順序非依存）。
export function validateSource(value: unknown): ImportSource {
  if (
    !record(value) ||
    value['version'] !== 1 ||
    value['source'] !== 'codex' ||
    !Array.isArray(value['files']) ||
    value['files'].length === 0 ||
    value['files'].length > IMPORT_LIMITS.files
  )
    throw new MemoryImportRequestError('Invalid version 1 Codex source set.');
  let bytes = 0;
  const seen = new Set<string>();
  const files = value['files'].map((file: unknown): ImportSourceFile => {
    if (
      !record(file) ||
      typeof file['path'] !== 'string' ||
      !validSourcePath(file['path']) ||
      typeof file['content'] !== 'string' ||
      file['content'].includes('\0')
    )
      throw new MemoryImportRequestError(
        'Invalid Codex Markdown resource. Only memory Markdown and rollout_summaries/*.md are accepted.',
      );
    const size = Buffer.byteLength(file['content']);
    bytes += size;
    if (
      size > IMPORT_LIMITS.fileBytes ||
      bytes > IMPORT_LIMITS.totalBytes ||
      seen.has(file['path'].toLowerCase())
    )
      throw new MemoryImportRequestError(
        'Source exceeds limits or contains duplicate paths.',
      );
    seen.add(file['path'].toLowerCase());
    return { path: file['path'], content: file['content'] };
  });
  if (
    !files.some(
      (file) => file.path === 'MEMORY.md' || file.path === 'memory_summary.md',
    )
  )
    throw new MemoryImportRequestError(
      'Select the Codex memories folder containing MEMORY.md or memory_summary.md.',
    );
  return {
    version: 1,
    source: 'codex',
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}
// 【補足】unified + remark-parse による Markdown パーサー（mdast という構文木を返す）。
// 見出しノードの位置（offset/line）を得るためだけに使い、本文の変換はしない。
const parser = unified().use(remarkParse);
// 【補足】見出しの生テキストからタイトル文字列を取り出す。Markdown の見出しは 2 形式ある:
//   - ATX 形式: `## Title ##` → 先頭の # 群と末尾の閉じ # を除去
//   - setext 形式: `Title\n=====`（下線）→ 最終行（下線）を除いて連結
function headingTitle(raw: string): string {
  const atx = raw.match(/^ {0,3}#{1,6}(?:[\t ]+|$)/);
  if (atx)
    return raw
      .slice(atx[0].length)
      .replace(/[\t ]+#+[\t ]*$/, '')
      .trim();
  // A setext heading's slice includes its underline on the next line.
  // setext 見出しの切り出し範囲には、次の行の下線も含まれている。
  return raw
    .split(/\r\n|[\r\n]/)
    .slice(0, -1)
    .join(' ')
    .trim();
}
// 【補足】セクション本文と見出しから推奨スコープを決める。戻り値型の Pick<T, K> は T から
// 指定プロパティだけを抜き出した型。判定手順:
//   1. 本文中の `cwd = ...` / `cwd: \`...\`` 形式の記述と、絶対パスそのものの見出しを候補として集める
//   2. 末尾のスラッシュや句読点を除いた候補が 1 種類だけで、絶対パスであり、ワイルドカード・制御文字・
//      地の文混入（prose）・引用なし空白を含まない → 'project'（sourceProject にパスを入れる）
//   3. 候補があるが曖昧 → 'unassigned'
//   4. memory_summary.md の「User profile / User preferences」見出し → 'user'
//   5. それ以外 → 'unassigned'
// 推測で誤ったプロジェクトに書き込まないよう、確信できない場合は常に手動指定に倒す設計。
function scopeFor(
  content: string,
  title: string,
  summary: boolean,
): Pick<ImportSection, 'suggestedScope' | 'sourceProject' | 'reason'> {
  const scopes: Array<{ value: string; quoted: boolean; prose: boolean }> = [];
  // 【補足】正規表現の捕捉グループ: match[1] はバッククォートで囲まれた値、match[2] は囲まれていない値。
  // matchAll はグローバル正規表現の全一致をイテレーターで返す。
  for (const match of content.matchAll(
    /(?:^|[\s;(])cwd\s*[=:]\s*(?:`([^`\n]+)`|([^\r\n,;()\s]+))/gim,
  )) {
    if (match[1] !== undefined) {
      scopes.push({ value: match[1].trim(), quoted: true, prose: false });
      continue;
    }
    const trailing = content
      .slice(match.index + match[0].length)
      .split(/\r\n|[\r\n]/, 1)[0]!
      .trim();
    scopes.push({
      value: match[2].trim(),
      quoted: false,
      // The unquoted form ends at whitespace; prose after the value means the
      // capture is not a path.
      // 引用なしの形式は空白で値が終わる。値の後ろに地の文が続くなら、
      // 捕捉した文字列はパスではない。
      prose: /[^\s,;()]/.test(trailing),
    });
  }
  const heading = title.trim();
  if (/^(?:\/|[A-Za-z]:[\\/])/.test(heading))
    scopes.push({
      value: heading.replace(/^`|`$/g, ''),
      quoted: false,
      prose: false,
    });
  const strip = (value: string) =>
    value.replace(/[\\/]+$/, '').replace(/[.:!?'"]+$/, '');
  const unique = [...new Set(scopes.map((scope) => strip(scope.value)))];
  if (
    unique.length === 1 &&
    /^(?:\/|[A-Za-z]:[\\/])/.test(unique[0]) &&
    scopes.every(
      (scope) =>
        !scope.prose &&
        !/[*?{}[\]\p{Cc}]|\bcwd\s*[=:]/u.test(scope.value) &&
        (scope.quoted || !/\s/.test(scope.value)),
    )
  )
    return {
      suggestedScope: 'project',
      sourceProject: unique[0],
      reason: 'Source project hint; explicit target mapping is required.',
    };
  if (scopes.length)
    return {
      suggestedScope: 'unassigned',
      reason: 'Ambiguous or unsupported project scope; assign explicitly.',
    };
  if (summary && /^(?:user profile|user preferences)$/i.test(title))
    return {
      suggestedScope: 'user',
      reason: 'Explicit user-level summary section.',
    };
  return {
    suggestedScope: 'unassigned',
    reason: 'No reliable project scope; assign explicitly.',
  };
}
// 【補足】ソースを検証し、セクション分割・スコープ推定・見積もりを行ってプレビューを返す。
// LLM もファイル書き込みも行わない純粋な計算（同じ入力なら同じ出力）。処理の流れ:
//   1. MEMORY.md 等から参照されている rollout_summaries/*.md を集め、欠落・未参照を警告に入れる
//   2. 各ファイルについてパーサーの計算量を事前に制限（見出し概算数・行数・記号数）
//   3. remark で構文木を作り、見出し一覧（位置・深さ・タイトル・直下の前置き本文）を得る
//   4. 区切りに使う見出し深さ depth を決め、その深さ以下の見出しを境界にセクションを切り出す
//   5. 各セクションに祖先見出しの前置きを連結して文脈を補い、スコープ推定・ID 付与
//   6. groupId ごとにまとめ、グループ別と全体の見積もり（estimateMemoryImport）を付ける
export function previewSource(input: unknown): ImportPreview {
  const source = validateSource(input);
  const sections: ImportSection[] = [];
  const warnings: string[] = [];
  let headingCount = 0;
  let lineCount = 0;
  let markerCount = 0;
  let expandedBytes = 0;
  const paths = new Set(source.files.map((file) => file.path));
  const referenced = new Set<string>();
  // 【補足】rollout_summaries 以外（MEMORY.md 等）から参照されている rollout ファイルだけを対象にする。
  // 参照されていない rollout ファイルは下のループで警告付きで除外される。
  for (const file of source.files.filter(
    (f) => !f.path.startsWith('rollout_summaries/'),
  )) {
    for (const match of file.content.matchAll(
      /rollout_summaries\/[\w.-]+\.md/g,
    ))
      referenced.add(match[0]);
  }
  for (const ref of referenced)
    if (!paths.has(ref)) warnings.push(`Missing referenced Markdown: ${ref}`);
  for (const file of source.files) {
    if (
      file.path.startsWith('rollout_summaries/') &&
      !referenced.has(file.path)
    ) {
      warnings.push(`Unreferenced supporting resource excluded: ${file.path}`);
      continue;
    }
    // remark parse cost is super-linear on heading-dense input, so reject an
    // over-approximate ATX count above a slack multiple of the cap before
    // parsing; the exact heading cap below still applies afterwards.
    //
    // 日本語
    // remark のパースコストは見出しが密集した入力で超線形に増えるため、パース前に
    // ATX 見出しの過大近似カウントが上限の一定倍（余裕を持たせた倍数）を超えたら拒否する。
    // パース後には下にある正確な見出し上限も引き続き適用される。
    const atxCandidates =
      file.content.match(/^ {0,3}#{1,6}(?:[\t ]|$)/gm)?.length ?? 0;
    if (headingCount + atxCandidates > 4 * IMPORT_LIMITS.headings)
      throw new MemoryImportRequestError(
        'Source exceeds the supported heading limit.',
      );
    // Bound parser work independently of heading syntax, including setext and
    // pathological inline delimiters. These conservative limits include code.
    //
    // 日本語
    // 見出し構文とは無関係に、setext 見出しや病的なインライン区切り記号も含めてパーサーの
    // 作業量を制限する。これらの保守的な上限はコード部分も数に含める。
    // 【補足】行数は \n と単独の \r（旧 Mac 改行）を数え、記号数は強調・リンク・HTML・コード等の
    // 区切りになり得る文字を数える。行数・記号数はファイルをまたいで累積する点に注意。
    for (let i = 0; i < file.content.length; i++) {
      const char = file.content[i];
      if (char === '\n' || (char === '\r' && file.content[i + 1] !== '\n'))
        lineCount++;
      if ('*_~[]<>!`&\\'.includes(char)) markerCount++;
      if (
        lineCount > IMPORT_LIMITS.markdownLines ||
        markerCount > IMPORT_LIMITS.inlineMarkers
      )
        throw new MemoryImportRequestError(
          'Source exceeds the Markdown complexity limit; split it into smaller source sets before importing.',
        );
    }
    const tree = parser.parse(file.content);
    // 【補足】トップレベルの見出しノードだけを取り出す（リスト内等の入れ子見出しは対象外）。
    // preface はその見出し行から次の見出しの直前までのテキスト（見出し行自体を含む）。`!`（非 null アサーション）は
    // 「パーサーが位置情報を必ず付ける」前提で undefined の可能性を型から外している。
    const headings = tree.children
      .filter((node) => node.type === 'heading')
      .map((node, index, nodes) => ({
        offset: node.position!.start.offset!,
        line: node.position!.start.line,
        depth: node.depth as number,
        title: headingTitle(
          file.content.slice(
            node.position!.start.offset!,
            node.position!.end.offset!,
          ),
        ),
        preface: file.content
          .slice(
            node.position!.start.offset!,
            nodes[index + 1]?.position!.start.offset,
          )
          .trim(),
      }));
    headingCount += headings.length;
    if (headingCount > IMPORT_LIMITS.headings)
      throw new MemoryImportRequestError(
        'Source exceeds the supported heading limit.',
      );
    // 【補足】セクション区切りの深さ depth を決める:
    //   - 基本は最も浅い見出しの深さ（memory_summary.md は ## 単位で区切る）
    //   - ただし絶対パス見出しや cwd 記述を持つ「プロジェクト見出し」があれば、その深さまで細かく区切る
    //     （プロジェクトごとの内容が 1 セクションに混ざらないようにするため）
    const scopedDepths = headings
      .filter(
        (heading) =>
          /^(?:`?\/|`?[A-Za-z]:[\\/])/.test(heading.title) ||
          /\bcwd\s*[=:]/i.test(heading.preface),
      )
      .map((heading) => heading.depth);
    const minDepth = headings.length
      ? Math.min(...headings.map((h) => h.depth))
      : 1;
    const depth = Math.max(
      file.path === 'memory_summary.md' ? 2 : minDepth,
      ...scopedDepths,
    );
    const boundaries = headings.filter((heading) => heading.depth <= depth);
    // 【補足】最初の見出しより前に本文がある（または見出しが無い）場合は、ファイル先頭を
    // 深さ 0 の仮想境界として追加し、タイトルにはファイルパスを使う。
    if (!boundaries.length || boundaries[0].offset > 0)
      boundaries.unshift({
        offset: 0,
        line: 1,
        title: file.path,
        depth: 0,
        preface: '',
      });
    for (let i = 0; i < boundaries.length; i++) {
      const boundary = boundaries[i];
      const own = file.content
        .slice(boundary.offset, boundaries[i + 1]?.offset)
        .trim();
      // 【補足】空・バージョン表記だけ（例: "v1"）・見出し行だけのセクションは中身がないのでスキップ。
      if (
        !own ||
        /^v\d+$/.test(own) ||
        own
          .split(/\r\n|[\r\n]/)
          .every((line) => !line.trim() || /^#{1,6}\s/.test(line))
      )
        continue;
      // 【補足】境界より前の見出しをスタックで走査し、この境界の祖先見出し（自分より浅い見出しの連鎖）
      // を求める。深さが同じか深い見出しは pop して置き換える、典型的な見出しツリー構築手順。
      // `typeof headings` は変数 headings の型をそのまま再利用する型クエリ。
      const ancestors: typeof headings = [];
      for (const heading of headings) {
        if (heading.offset >= boundary.offset) break;
        while (ancestors.length && ancestors.at(-1)!.depth >= heading.depth)
          ancestors.pop();
        ancestors.push(heading);
      }
      while (ancestors.length && ancestors.at(-1)!.depth >= boundary.depth)
        ancestors.pop();
      // 【補足】祖先見出しの前置き本文 + 自身の本文を連結してセクション内容にする（共有文脈の展開）。
      // 共有文脈が多数のセクションにコピーされるため、展開後の合計バイト数も上限で制限する
      // （2 * (parts.length - 1) は連結用の '\n\n' の分）。
      const parts = [...ancestors.map((heading) => heading.preface), own];
      expandedBytes +=
        parts.reduce((bytes, part) => bytes + Buffer.byteLength(part), 0) +
        2 * (parts.length - 1);
      if (expandedBytes > IMPORT_LIMITS.totalBytes)
        throw new MemoryImportRequestError(
          'Source expanded context exceeds 8 MiB; split shared context and project groups before importing.',
        );
      const content = parts.join('\n\n');
      let scope = scopeFor(
        content,
        boundary.title,
        file.path === 'memory_summary.md',
      );
      // 【補足】本文に cwd 記述がなく未割り当てになった場合のみ、直近の親見出しのタイトル
      // （例: 絶対パスの見出し）でスコープを再判定する。
      if (
        scope.suggestedScope === 'unassigned' &&
        !/\bcwd\s*[=:]/i.test(content)
      ) {
        const parent = ancestors.at(-1);
        if (parent)
          scope = scopeFor(
            content,
            parent.title,
            file.path === 'memory_summary.md',
          );
      }
      const references = [
        ...new Set(
          Array.from(
            content.matchAll(/rollout_summaries\/[\w.-]+\.md/g),
            (m) => m[0],
          ),
        ),
      ];
      const selectable =
        Buffer.byteLength(content) <= IMPORT_LIMITS.sectionBytes;
      if (!selectable)
        warnings.push(
          `${file.path}:${boundary.line}: section exceeds ${IMPORT_LIMITS.sectionBytes} bytes; split it before import.`,
        );
      // 【補足】ID はパスと内容から決定的に生成（NUL 区切りで連結の曖昧さを防ぐ）。
      // 同一 ID（完全に同じ内容）のセクションは重複として捨てる。
      const id = digest(`${file.path}\0${content}`);
      if (sections.some((section) => section.id === id)) continue;
      sections.push({
        id,
        groupId: digest(
          `${scope.suggestedScope}\0${scope.sourceProject ?? ''}`,
        ),
        title: boundary.title,
        path: file.path,
        line: boundary.line,
        content,
        references,
        ...scope,
        selectable,
      });
    }
  }
  // 【補足】セクションを groupId ごとにまとめる。Omit<T, K> は T から K を除いた型、
  // `ImportPreview['groups'][number]` は配列要素の型を取り出す書き方。
  // Map は挿入順を保つので、グループの並びは最初に現れたセクション順になる。
  const groups = new Map<
    string,
    Omit<ImportPreview['groups'][number], 'estimate'>
  >();
  for (const section of sections) {
    const group = groups.get(section.groupId) ?? {
      id: section.groupId,
      scope: section.suggestedScope,
      sourceProject: section.sourceProject,
      sectionIds: [],
    };
    group.sectionIds.push(section.id);
    groups.set(group.id, group);
  }
  return {
    version: 1,
    kind: 'preview',
    digest: digest(JSON.stringify(source)),
    groups: [...groups.values()].map((group) => ({
      ...group,
      estimate: estimateMemoryImport(
        sections.filter(
          (section) => section.selectable && section.groupId === group.id,
        ),
      ),
    })),
    sections,
    warnings,
    estimate: estimateMemoryImport(
      sections.filter((section) => section.selectable),
    ),
  };
}
// 【補足】ローカルの Codex メモリーフォルダーを読み込んで ImportSource を作る。
// 呼び出し元は packages/cli/src/commands/memory.ts（CLI のみ。daemon 経路はクライアントが
// ファイル内容を JSON で送るのでこの関数を使わない）。手順:
//   1. MEMORY.md と memory_summary.md を読む（存在しなければ ENOENT として無視）
//   2. それらの本文中から rollout_summaries/*.md への参照を抽出
//   3. rollout_summaries ディレクトリが実ディレクトリ（シンボリックリンクでない）なら参照先を読む
//   4. 最後に validateSource() で共通検証
export async function readLocalSource(
  directory: string,
): Promise<ImportSource> {
  const root = await fs.realpath(directory);
  const files: ImportSourceFile[] = [];
  // 【補足】1 ファイルを安全に読み込む内部関数。TOCTOU（チェックと使用の間の差し替え）対策として:
  //   - lstat でシンボリックリンク・非通常ファイル・サイズ超過を事前に拒否
  //   - O_NOFOLLOW でリンクを辿らずに open、O_NONBLOCK で FIFO 等による待ち続けを回避
  //   - open 後のハンドルで再度 stat して「開いた実体」を確認
  //   - 上限 +1 バイトのバッファまでしか読まず、超えたら（読み込み中にファイルが伸びたら）拒否
  // `?? 0` は Windows など定数が存在しない OS 向けのフォールバック。
  const read = async (relative: string) => {
    const file = path.join(root, relative);
    const info = await fs.lstat(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size > IMPORT_LIMITS.fileBytes
    )
      throw new Error('Source must contain regular bounded Markdown files.');
    const handle = await fs.open(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > IMPORT_LIMITS.fileBytes)
        throw new Error('Source changed while opening.');
      const buffer = Buffer.alloc(IMPORT_LIMITS.fileBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = await handle.read(
          buffer,
          length,
          buffer.length - length,
          null,
        );
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (
        length > IMPORT_LIMITS.fileBytes ||
        files.reduce(
          (sum, entry) => sum + Buffer.byteLength(entry.content),
          length,
        ) > IMPORT_LIMITS.totalBytes
      )
        throw new Error('Source exceeds byte limits.');
      files.push({
        path: relative,
        content: buffer.subarray(0, length).toString('utf8'),
      });
    } finally {
      // 【補足】例外の有無にかかわらずファイルハンドルを閉じる（Java の try-finally と同じ）。
      await handle.close();
    }
  };
  // 【補足】どちらか一方が無いのは正常（ENOENT は無視）。両方無い場合は最後の validateSource() が
  // 「MEMORY.md か memory_summary.md を含むフォルダーを選んで」というエラーにする。
  // `as NodeJS.ErrnoException` は catch した unknown 値を Node のエラー型とみなして code を読むキャスト。
  for (const name of ['MEMORY.md', 'memory_summary.md']) {
    try {
      await read(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const refs = new Set(
    files.flatMap((file) =>
      Array.from(
        file.content.matchAll(/rollout_summaries\/[\w.-]+\.md/g),
        (m) => m[0],
      ),
    ),
  );
  if (refs.size + files.length > IMPORT_LIMITS.files)
    throw new Error('Too many referenced source files.');
  // 【補足】rollout_summaries ディレクトリ自体がシンボリックリンクならフォルダー外を読まされる
  // 恐れがあるので拒否する。ディレクトリが無い・個別ファイルが無い場合は読み飛ばし、
  // previewSource() 側で「Missing referenced Markdown」警告になる。
  if (refs.size) {
    const dir = await fs
      .lstat(path.join(root, 'rollout_summaries'))
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return undefined;
        throw error;
      });
    if (dir && (!dir.isDirectory() || dir.isSymbolicLink()))
      throw new Error('Supporting resource directory must not be a symlink.');
    if (dir)
      for (const ref of refs) {
        try {
          await read(ref);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
  }
  return validateSource({ version: 1, source: 'codex', files });
}
