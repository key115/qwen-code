import extensionIconUrl from '../assets/icons/at-extension.svg';
import fileIconUrl from '../assets/icons/at-file.svg';
import mcpIconUrl from '../assets/icons/at-mcp.svg';
import skillIconUrl from '../assets/icons/at-skill.svg';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type {
  UserMessageContentParser,
  WebShellBuiltinComposerTagKind,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
  WebShellComposerTagKind,
  WebShellUserMessagePart,
} from '../customization';

// 【補足】このファイルの役割: 入力欄の「タグ（チップ）」を扱う共通ロジック。タグとは、@ で参照した
// ファイル・スキル・MCP・拡張機能などを、入力欄内に小さなチップとして表示したもの。
// 主な機能:
// - 表示用の文字列・アイコン URL の取得
// - 送信時に、プロンプト文字列のどの範囲がどのタグかを示す注釈（DaemonInputAnnotation）の作成
// - 送信済みメッセージを表示するとき、注釈を使って文字列をテキスト片とタグ片に分割
// - ホストが提供するメッセージ解析関数（parser）の安全な実行
// 主な呼び出し元: hooks/useComposerCore.ts（入力欄本体）、components/messages/UserMessage.tsx、
// components/QueuedPromptDisplay.tsx。

// Shared UI-facing shape for composer tags across React and CodeMirror.
// React コンポーネントと CodeMirror（エディタ）の両方で使う、タグの表示用の共通データ形状。
export interface ComposerTagViewModel {
  tagLabel: string;
  tagValue: string;
  fallback: string;
  iconUrl?: string;
}

// 【補足】メッセージ本文を分割した 1 片。普通のテキストか、タグ（参照）のどちらか。
export type ComposerTagContentSegment =
  | { type: 'text'; text: string }
  | { type: 'reference'; tag: WebShellComposerTag };

/**
 * Composer-tag display getters.
 *
 * These live here rather than in `hooks/useComposerCore.ts` on purpose: that
 * module imports the whole CodeMirror editor at top level, and read-only
 * consumers (`UserMessage`, and through it the `@qwen-code/web-shell/transcript`
 * entry that `/export html` bundles) need nothing but these three string
 * getters. Importing them from `useComposerCore` dragged ~1 MB of CodeMirror
 * into every exported HTML file (#11031).
 *
 * 日本語
 * 入力欄タグの表示用ゲッター。
 *
 * これらを `hooks/useComposerCore.ts` ではなくここに置いているのは意図的である。あのモジュールは
 * CodeMirror エディタ全体をトップレベルで import しており、読み取り専用の利用側（`UserMessage`、
 * そしてそれを経由する、`/export html` がバンドルする `@qwen-code/web-shell/transcript` エントリ）は
 * この 3 つの文字列ゲッターしか必要としない。`useComposerCore` から import していたときは、
 * 書き出したすべての HTML ファイルに約 1 MB の CodeMirror が引き込まれていた（#11031）。
 */
export function getComposerTagLabel(tag: WebShellComposerTag): string {
  return tag.label?.trim() ?? '';
}

export function getComposerTagValue(tag: WebShellComposerTag): string {
  return tag.value?.trim() ?? '';
}

// 【補足】表示文字列の優先順位: value → label → id。`||` は空文字も偽として次に進む
// （`??` は null/undefined のときだけ次に進む点が異なる）。
export function getComposerTagDisplay(tag: WebShellComposerTag): string {
  return getComposerTagValue(tag) || getComposerTagLabel(tag) || tag.id;
}

// 【補足】クリックでプレビューできる「ファイル」タグか（ディレクトリは除く）を判定する型ガード。
// metadata.fileKind があればそれに従い、なければ末尾が "/" でないことで判断する。
export function isPreviewableFileComposerTag(
  tag: WebShellComposerTag,
): tag is WebShellComposerTag & { kind: 'file'; value: string } {
  if (tag.kind !== 'file' || !tag.value) return false;
  const fileKind = (tag.metadata as { fileKind?: unknown } | undefined)
    ?.fileKind;
  if (fileKind !== undefined) return fileKind === 'file';
  return !(tag.serialized ?? tag.value).trim().endsWith('/');
}

// 【補足】ホストのコードなど外部から来た値が、タグとして正しい形かを実行時に検証する型ガード。
// id は必須の文字列、その他のフィールドは省略可だが、あれば型が合っていること。
export function isValidComposerTag(tag: unknown): tag is WebShellComposerTag {
  if (!tag || typeof tag !== 'object') return false;
  const candidate = tag as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    (candidate.label === undefined || typeof candidate.label === 'string') &&
    (candidate.value === undefined || typeof candidate.value === 'string') &&
    (candidate.removable === undefined ||
      typeof candidate.removable === 'boolean') &&
    (candidate.kind === undefined || typeof candidate.kind === 'string') &&
    (candidate.icon === undefined || typeof candidate.icon === 'string') &&
    (candidate.serialized === undefined ||
      typeof candidate.serialized === 'string')
  );
}

function isValidUserMessagePart(
  part: unknown,
): part is WebShellUserMessagePart {
  if (!part || typeof part !== 'object') return false;
  const candidate = part as Record<string, unknown>;
  if (candidate.type === 'text') return typeof candidate.text === 'string';
  if (candidate.type !== 'tag') return false;
  return isValidComposerTag(candidate.tag);
}

export interface ParseUserMessageContentOptions {
  requireSourcePreservation?: boolean;
}

// 【補足】ホストが提供したメッセージ解析関数（parser）を安全に実行し、テキスト片とタグ片の配列を得る。
// 次のいずれかなら null を返し、呼び出し側は解析なしの表示にフォールバックする:
// - parser がない / 例外を投げた（警告ログを出す）
// - 結果が空配列・配列でない・不正な片を含む
// - requireSourcePreservation 指定時に、片を連結し直した文字列が元の本文と一致しない
//   （解析で文字が増減していたら、表示が実際の送信内容とずれるため採用しない）
export function parseUserMessageContentSafely(
  content: string,
  parser: UserMessageContentParser | undefined,
  warning: string,
  options: ParseUserMessageContentOptions = {},
): readonly WebShellUserMessagePart[] | null {
  if (!parser) return null;
  try {
    const parts = parser(content);
    if (
      !Array.isArray(parts) ||
      parts.length === 0 ||
      !parts.every(isValidUserMessagePart)
    ) {
      return null;
    }
    if (
      options.requireSourcePreservation &&
      parts
        .map((part) =>
          part.type === 'text' ? part.text : getComposerTagSerialized(part.tag),
        )
        .join('') !== content
    ) {
      return null;
    }
    return parts;
  } catch (error) {
    console.warn(warning, error);
    return null;
  }
}

// Resolves tag kind metadata to asset URLs; it does not render icon components.
// タグの種類をアイコン画像の URL に対応付けるだけで、アイコンのコンポーネントを描画するわけではない。
// 【補足】SVG の import は、ビルドツール（Vite）によって配信用 URL 文字列に置き換えられる。
const builtinTagIconUrls: Record<WebShellBuiltinComposerTagKind, string> = {
  extension: extensionIconUrl,
  file: fileIconUrl,
  mcp: mcpIconUrl,
  skill: skillIconUrl,
};
const builtinTagIconUrlSet = new Set(Object.values(builtinTagIconUrls));

// 【補足】hasOwnProperty で「そのオブジェクト自身のキー」だけを見る。kind に "toString" や
// "__proto__" のような名前が来ても、プロトタイプ由来のプロパティを誤って返さないため。
function getOwnIconUrl(
  iconUrls: WebShellComposerTagIconMap | undefined,
  kind: string,
): string | undefined {
  if (!iconUrls || !Object.prototype.hasOwnProperty.call(iconUrls, kind)) {
    return undefined;
  }
  const iconUrl = iconUrls[kind];
  return typeof iconUrl === 'string' ? iconUrl : undefined;
}

// 【補足】タグがプロンプト文字列の中で実際にどう書かれるか（例: "@src/index.ts"）。
// 優先順位: serialized → value → label → id。
export function getComposerTagSerialized(tag: WebShellComposerTag): string {
  return (
    tag.serialized?.trim() || tag.value?.trim() || tag.label?.trim() || tag.id
  );
}

// 【補足】アイコン URL を返す。ホストが渡した独自アイコン（customIconUrls）を優先し、なければ組み込みアイコン。
export function getComposerTagIconUrl(
  kind: WebShellComposerTagKind | undefined,
  customIconUrls?: WebShellComposerTagIconMap,
): string | undefined {
  if (!kind) return undefined;
  return (
    getOwnIconUrl(customIconUrls, kind) ??
    getOwnIconUrl(builtinTagIconUrls, kind)
  );
}

export function isBuiltinComposerTagIconUrl(
  iconUrl: string | undefined,
): boolean {
  return iconUrl !== undefined && builtinTagIconUrlSet.has(iconUrl);
}

// An inline chip's editor-known range, expressed in final prompt offsets.
// The composer already knows where each inline chip lives; carrying the
// range through submit keeps the annotation on the chip instead of an
// earlier plain-text look-alike (#12980).
// インラインのチップについて、エディタが把握している範囲を、最終的なプロンプト上のオフセットで表したもの。
// 入力欄は各インラインチップの位置をすでに知っているので、その範囲を送信時まで持ち回ることで、
// 注釈が手前にある同じ見た目の普通のテキストではなく、チップ自体に付くようにする（#12980）。
export interface ComposerTagKnownPlacement {
  start: number;
  end: number;
  tag: WebShellComposerTag;
}

// 【補足】タグ 1 つ分の「参照」注釈を作る。start〜end はプロンプト文字列内の位置、text はその範囲の文字列。
// 値のあるフィールドだけを条件付きスプレッドで含める（undefined のキーを JSON に残さないため）。
function createReferenceAnnotation(
  tag: WebShellComposerTag,
  start: number,
  end: number,
  serialized: string,
): DaemonInputAnnotation {
  return {
    type: 'reference',
    start,
    end,
    text: serialized,
    reference: {
      id: tag.id,
      ...(tag.kind ? { kind: tag.kind } : {}),
      ...(tag.label ? { label: tag.label } : {}),
      ...(tag.value ? { value: tag.value } : {}),
      ...(tag.metadata !== undefined ? { metadata: tag.metadata } : {}),
      ...(tag.serialized ? { serialized: tag.serialized } : {}),
      ...(tag.removable !== undefined ? { removable: tag.removable } : {}),
    },
  };
}

// 【補足】送信するプロンプト文字列 content に対して、タグの注釈一覧を作る。
// 1. tags（位置不明のタグ）: 前から順に、cursor 以降で最初に現れる serialized 文字列の位置に割り当てる。
// 2. knownPlacements（エディタが位置を知っているインラインチップ）: その範囲の文字列が一致すれば採用。
//    一致しない（範囲が古い）ときは、本文中にその文字列がちょうど 1 回だけ現れる場合に限りその位置を使う。
// 呼び出し元: hooks/useComposerCore.ts の送信処理。デーモンはこの注釈をメッセージと一緒に保存し、
// 後で splitComposerTagContentByAnnotations がチップを再現するのに使う。
export function createInputAnnotationsFromComposerTags(
  content: string,
  tags: readonly WebShellComposerTag[],
  knownPlacements?: readonly ComposerTagKnownPlacement[],
): DaemonInputAnnotation[] {
  const annotations: DaemonInputAnnotation[] = [];
  let cursor = 0;
  for (const tag of tags) {
    const serialized = getComposerTagSerialized(tag);
    if (!serialized) continue;
    const start = content.indexOf(serialized, cursor);
    if (start < 0) continue;
    const end = start + serialized.length;
    annotations.push(createReferenceAnnotation(tag, start, end, serialized));
    cursor = end;
  }
  for (const placement of knownPlacements ?? []) {
    const serialized = getComposerTagSerialized(placement.tag);
    if (!serialized) continue;
    const { start, end } = placement;
    // Offsets cross a coordinate-space boundary here (editor document vs
    // final prompt); never emit an annotation whose text does not match.
    // ここでオフセットは座標系の境界（エディタの文書 と 最終プロンプト）をまたぐ。
    // 範囲内の文字列が一致しない注釈は決して出力しない。
    if (
      start >= 0 &&
      end > start &&
      end <= content.length &&
      content.slice(start, end) === serialized
    ) {
      annotations.push(
        createReferenceAnnotation(placement.tag, start, end, serialized),
      );
      continue;
    }
    // A stale range (the document text under a chip can drift from its
    // serialized form, which also shifts every later chip) must not drop the
    // annotation outright: fall back to the text, but only when the
    // serialized form occurs exactly once. A unique match cannot annotate
    // the wrong span; a repeated one stays plain text rather than guessing
    // (#12980).
    // 範囲が古くなっている（チップの下の文書テキストが serialized 形式からずれることがあり、
    // それ以降のチップもすべてずれる）からといって、注釈を丸ごと捨ててはならない。テキストから探す方に
    // フォールバックするが、それは serialized 形式がちょうど 1 回だけ現れる場合に限る。一意な一致なら
    // 間違った範囲に注釈を付けることはありえず、複数回現れる場合は推測せず普通のテキストのままにする（#12980）。
    const first = content.indexOf(serialized);
    if (first < 0 || first !== content.lastIndexOf(serialized)) continue;
    annotations.push(
      createReferenceAnnotation(
        placement.tag,
        first,
        first + serialized.length,
        serialized,
      ),
    );
  }
  return annotations;
}

// User messages render chips only from submit-time annotations. Without that
// metadata, the serialized text remains plain text instead of being guessed.
// ユーザーメッセージは、送信時に作られた注釈からだけチップを描画する。そのメタデータがなければ、
// serialized 形式のテキストは推測でチップ化せず、普通のテキストのまま表示する。
// 【補足】注釈は start 順に並んでいる前提で、範囲が重なる・逆行する・本文と一致しないものは読み飛ばす。
export function splitComposerTagContentByAnnotations(
  content: string,
  inputAnnotations?: readonly DaemonInputAnnotation[],
): ComposerTagContentSegment[] {
  if (!inputAnnotations || inputAnnotations.length === 0) {
    return [{ type: 'text', text: content }];
  }
  const segments: ComposerTagContentSegment[] = [];
  let cursor = 0;
  for (const annotation of inputAnnotations) {
    // Annotations cross a trust boundary (persisted JSONL, request `_meta`):
    // skip non-object entries instead of throwing on `null`.
    // 注釈は信頼境界をまたいで届く（保存された JSONL、リクエストの `_meta`）。
    // オブジェクトでないエントリは、`null` で例外を投げるのではなく読み飛ばす。
    if (!annotation || annotation.type !== 'reference') continue;
    const { start, end, text } = annotation;
    const reference: DaemonInputAnnotation['reference'] | undefined =
      annotation.reference;
    if (
      !reference ||
      typeof reference.id !== 'string' ||
      start < cursor ||
      end <= start ||
      end > content.length ||
      content.slice(start, end) !== text
    ) {
      continue;
    }
    if (cursor < start) {
      segments.push({ type: 'text', text: content.slice(cursor, start) });
    }
    const metadata = (reference as typeof reference & { metadata?: unknown })
      .metadata;
    segments.push({
      type: 'reference',
      tag: {
        id: reference.id,
        ...(reference.kind ? { kind: reference.kind } : {}),
        ...(reference.label ? { label: reference.label } : {}),
        ...(reference.value ? { value: reference.value } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        serialized: reference.serialized ?? text,
        ...(reference.removable !== undefined
          ? { removable: reference.removable }
          : {}),
      },
    });
    cursor = end;
  }
  if (cursor < content.length) {
    segments.push({ type: 'text', text: content.slice(cursor) });
  }
  return segments.length > 0 ? segments : [{ type: 'text', text: content }];
}

// Normalizes display fields so each renderer can keep its own shell and styles.
// 表示用のフィールドを正規化し、各レンダラー（React / CodeMirror）が独自の外枠とスタイルを保てるようにする。
// 【補足】組み込みの種類（file / skill / mcp / extension）はアイコンで種類が分かるので、ラベルを空にする。
export function getComposerTagViewModel(
  tag: WebShellComposerTag,
  composerTagIcons?: WebShellComposerTagIconMap,
): ComposerTagViewModel {
  const rawTagLabel = tag.label?.trim() ?? '';
  const tagValue = tag.value?.trim() ?? '';
  const isBuiltinTag = tag.kind
    ? getOwnIconUrl(builtinTagIconUrls, tag.kind)
    : undefined;
  return {
    tagLabel: isBuiltinTag ? '' : rawTagLabel,
    tagValue,
    fallback: tag.id,
    iconUrl: getComposerTagIconUrl(tag.kind, composerTagIcons),
  };
}
