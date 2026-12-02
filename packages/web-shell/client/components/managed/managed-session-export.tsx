// 【補足】このファイルの役割: マネージドセッションの会話を、オフラインで読める HTML または Markdown として
// エクスポート（ダウンロード）する。ManagedSessionsPage.tsx のエクスポート操作から downloadManagedSession() が呼ばれる。
// 処理は 3 段階:
//   1. collectManagedReadingExport(): サーバーのエクスポート用スナップショット API をページングで取得し、
//      整合性（同一スナップショット・重複なし・通番の範囲）を検証する。
//   2. renderManagedReadingExport(): 読みやすいブロック列を Markdown か静的 HTML 文字列に描画する。
//   3. downloadManagedSession(): Blob URL を作って <a download> をクリックさせ、ファイル保存させる。
// エクスポートは 32 MiB が上限。エラーは 'export_not_ready' 等のコード文字列を message に持つ Error で通知され、
// 呼び出し側が managed-lifecycle-messages.ts の文言に対応付ける。
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedExportItem,
  ManagedExportPage,
} from './managed-agent-provider';

// 【補足】エクスポートの最大サイズ（取得データと最終出力の両方に適用）。
export const MANAGED_EXPORT_MAX_BYTES = 32 * 1024 * 1024;
// 【補足】出力 1 ブロック（発言者ロール・時刻・本文・添付画像）。
interface ExportBlock {
  role: string;
  createdAt?: string;
  text: string;
  images: { data: string; mimeType: string }[];
}
// 【補足】収集済みのエクスポートデータ。snapshotThroughSequence は「このイベント通番までを含む」という
// スナップショットの水位線（watermark）。consistency='live' は実行中セッションの途中経過を含みうることを示す。
export interface ManagedReadingExport {
  session: ManagedAgentSessionSummary;
  exportedAt: string;
  snapshotThroughSequence: number;
  consistency?: 'live';
  blocks: ExportBlock[];
}
// 【補足】unknown をプレーンオブジェクトとして安全に扱うためのヘルパー（それ以外は空オブジェクト）。
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown) {
  return typeof value === 'string' ? value : '';
}
// 【補足】サーバーのアイテム（メッセージ・ツール呼び出し等）を出力ブロックへ変換する。
// - 公開された推論（reasoning）と回答が混在する場合は見出しで区別する。推論のみならロールを 'reasoning' に。
// - 入力添付: 画像は MIME と Base64 形式を検証して埋め込み、不正なら代替テキスト。テキストファイル
//   （managed-input:/// URI。managed-input.ts で作られる形式）はファイル名と本文を載せる。
// - ツール呼び出し: 引数は含めず（公開スナップショットに含まれないため）、結果プレビューのみ載せる。
function blocks(items: readonly ManagedExportItem[]): ExportBlock[] {
  return items.map((item) => {
    const attributes = object(item.attributes);
    const result = object(attributes['result']);
    const preview = object(result['preview']);
    const images: ExportBlock['images'] = [];
    const parts = item.content.filter((part) => part.text);
    const hasReasoning = parts.some((part) => part.type === 'reasoning');
    const reasoningOnly =
      hasReasoning && parts.every((part) => part.type === 'reasoning');
    const content = parts.map((part) =>
      hasReasoning && !reasoningOnly
        ? `### ${part.type === 'reasoning' ? 'Public reasoning' : 'Assistant answer'}\n\n${part.text}`
        : part.text!,
    );
    const attachments: unknown[] = Array.isArray(attributes['inputAttachments'])
      ? attributes['inputAttachments']
      : [];
    for (const raw of attachments) {
      const attachment = object(raw);
      if (attachment['type'] === 'image') {
        const mimeType = text(attachment['mimeType']);
        const data = text(attachment['data']);
        if (
          /^image\/(png|jpeg|gif|webp)$/.test(mimeType) &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(data)
        )
          images.push({ data, mimeType });
        else content.push('[Image attachment]');
      } else if (attachment['type'] === 'resource') {
        const resource = object(attachment['resource']);
        const uri = text(resource['uri']);
        if (uri.startsWith('managed-input:///')) {
          let name = uri.slice('managed-input:///'.length);
          try {
            name = decodeURIComponent(name);
          } catch {
            /* Keep the display name. （デコードに失敗したらエンコード済みの名前のまま表示する） */
          }
          content.push(`[Attachment: ${name}]\n${text(resource['text'])}`);
        }
      }
    }
    if (item.type === 'tool_call') {
      content.push(
        text(attributes['title']) || text(attributes['name']) || 'Tool',
      );
      content.push('[Arguments not included in this public snapshot.]');
      content.push(
        text(preview['text']) ||
          '[Result preview not included in this public snapshot.]',
      );
      if (
        preview['truncated'] === true ||
        result['truncated'] === true ||
        attributes['truncated'] === true
      )
        content.push(
          '[Truncated preview — download the full Artifact separately.]',
        );
    }
    return {
      role:
        item.type === 'tool_call'
          ? `tool · ${item.status}`
          : reasoningOnly
            ? 'reasoning'
            : item.role || item.type,
      createdAt: new Date(item.createdAt).toISOString(),
      text: content.filter(Boolean).join('\n\n'),
      images,
    };
  });
}
// 【補足】1 秒待つ Promise。中断シグナルが来たら即座に resolve する（reject ではない）。
// リスナーとタイマーは確実に後始末する。
function delay(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, 1_000);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}
// 【補足】エクスポートデータを収集する。
// 準備フェーズ（最大 30 秒）:
//   - preparation という子 AbortController を作り、呼び出し元の signal の中断を伝播させる。
//   - セッションを取得して lastSequence を確認し、スナップショットの水位線が lastSequence に
//     追いつくまで 1 秒間隔でポーリングする（サーバー側の取り込み遅延を待つ）。live 方式なら待たない。
//   - タイムアウトで中断された（呼び出し元は中断していない）場合は 'export_not_ready' にする。
// 取得フェーズ:
//   - nextCursor でページを辿り、全ページが同じ水位線であること、カーソルの循環が無いこと、
//     アイテムの重複・セッション違い・通番の範囲外が無いこと、合計サイズが上限以内であることを検証する。
export async function collectManagedReadingExport(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<ManagedReadingExport> {
  if (!provider.exportSnapshot) throw new Error('unsupported_export');
  const live = provider.exportConsistency === 'live';
  const preparation = new AbortController();
  const cancelPreparation = () => preparation.abort(signal.reason);
  signal.addEventListener('abort', cancelPreparation, { once: true });
  if (signal.aborted) cancelPreparation();
  const timer = setTimeout(() => preparation.abort(), 30_000);
  let session: ManagedAgentSessionSummary;
  let page: ManagedExportPage;
  try {
    session = await provider.getSession(sessionId, {
      clientId,
      signal: preparation.signal,
    });
    if (
      session.sessionId !== sessionId ||
      !Number.isSafeInteger(session.lastSequence) ||
      session.lastSequence! < 0
    )
      throw new Error('invalid_export_snapshot');
    do {
      preparation.signal.throwIfAborted();
      page = await provider.exportSnapshot(sessionId, {
        clientId,
        signal: preparation.signal,
      });
      if (
        !Number.isSafeInteger(page.snapshotThroughSequence) ||
        page.snapshotThroughSequence < 0
      )
        throw new Error('invalid_export_snapshot');
      if (live || page.snapshotThroughSequence >= session.lastSequence!) break;
      await delay(preparation.signal);
    } while (page.snapshotThroughSequence < session.lastSequence!);
  } catch (error) {
    if (preparation.signal.aborted && !signal.aborted)
      throw new Error('export_not_ready');
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancelPreparation);
    preparation.abort();
  }
  const watermark = page.snapshotThroughSequence;
  if (!Number.isSafeInteger(watermark) || watermark < 0)
    throw new Error('invalid_export_snapshot');
  const items: ManagedExportItem[] = [];
  const cursors = new Set<string>();
  const identities = new Set<string>();
  let bytes = 0;
  while (true) {
    signal.throwIfAborted();
    if (page.snapshotThroughSequence !== watermark)
      throw new Error('invalid_export_snapshot');
    bytes += new TextEncoder().encode(JSON.stringify(page.items)).byteLength;
    if (bytes > MANAGED_EXPORT_MAX_BYTES) throw new Error('export_too_large');
    for (const item of page.items) {
      if (
        item.sessionId !== sessionId ||
        identities.has(item.itemId) ||
        !Number.isSafeInteger(item.firstSequence) ||
        !Number.isSafeInteger(item.lastSequence) ||
        item.firstSequence < 0 ||
        item.firstSequence > item.lastSequence ||
        (live ? item.firstSequence > watermark : item.lastSequence > watermark)
      )
        throw new Error('invalid_export_snapshot');
      identities.add(item.itemId);
      items.push(item);
    }
    if (!page.hasMore) break;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error('invalid_export_snapshot');
    cursors.add(page.nextCursor);
    page = await provider.exportSnapshot(sessionId, {
      clientId,
      cursor: page.nextCursor,
      signal,
    });
  }
  return {
    session,
    exportedAt: new Date().toISOString(),
    snapshotThroughSequence: watermark,
    ...(live ? { consistency: 'live' as const } : {}),
    blocks: blocks(items),
  };
}

// 【補足】収集データを文字列に描画する。
// - md: 見出し・メタ情報・各ブロックを Markdown で連結（画像はプレースホルダのみ）。
// - html: React コンポーネントを renderToStaticMarkup でサーバーサイドレンダリング同様に静的 HTML 化する。
//   ツール出力は <pre>、それ以外は react-markdown で描画し、Markdown 内の画像は [alt] 表記に置換して
//   外部画像を読み込まない。添付画像は data: URL で埋め込む。
//   さらに CSP（Content-Security-Policy）メタタグで、スクリプト・外部リソース・フォーム送信を禁止し、
//   エクスポートしたファイルを開いても安全なようにしている。
export function renderManagedReadingExport(
  data: ManagedReadingExport,
  format: 'html' | 'md',
): string {
  let content: string;
  const title = data.session.title || data.session.sessionId;
  if (format === 'md') {
    content =
      `# ${title.replace(/[\r\n]/g, ' ')}\n\nSession: ${data.session.sessionId}\n\nExported: ${data.exportedAt}\n\n${data.consistency === 'live' ? 'Live export range' : 'Snapshot'}: ${data.snapshotThroughSequence}\n\n` +
      data.blocks
        .map(
          (block) =>
            `## ${block.role}\n\n${block.createdAt || ''}\n\n${block.text}\n\n${block.images.map(() => '[Image attachment]').join('\n')}\n`,
        )
        .join('\n');
  } else {
    const body = renderToStaticMarkup(
      <main>
        <h1>{title}</h1>
        <p>
          {data.session.sessionId} · {data.exportedAt} ·{' '}
          {data.consistency === 'live' ? 'Live export range' : 'Snapshot'}{' '}
          {data.snapshotThroughSequence}
        </p>
        {data.blocks.map((block, index) => (
          <section key={index}>
            <h2>{block.role}</h2>
            {block.createdAt && <time>{block.createdAt}</time>}
            {block.role.startsWith('tool') ? (
              <pre>{block.text}</pre>
            ) : (
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  img: ({ alt }) => <span>[{alt || 'Image'}]</span>,
                }}
              >
                {block.text}
              </ReactMarkdown>
            )}
            {block.images.map((image, index) => (
              <img
                key={index}
                alt="Attachment"
                src={`data:${image.mimeType};base64,${image.data}`}
              />
            ))}
          </section>
        ))}
      </main>,
    );
    content =
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">" +
      '<title>Qwen Code conversation</title><style>body{font:16px/1.6 system-ui,sans-serif;color:#202124;background:#fff}main{max-width:900px;margin:32px auto;padding:0 20px}section{border-top:1px solid #ddd;padding:16px 0}h2{font-size:16px;color:#555}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f5f5;padding:12px}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px}</style></head><body>' +
      body +
      '</body></html>';
  }
  if (new TextEncoder().encode(content).byteLength > MANAGED_EXPORT_MAX_BYTES)
    throw new Error('export_too_large');
  return content;
}
// 【補足】収集→描画→ダウンロードをまとめて行う。ファイル名はタイトルの記号を `_` に置換して 80 文字以内、
// 末尾にセッション ID の先頭 8 文字を付ける。クリックイベントの伝播を止めるのは、周囲のメニュー等の
// クリックハンドラが反応しないようにするため【推測】。Object URL は直後に解放する。
export async function downloadManagedSession(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string,
  format: 'html' | 'md',
  signal: AbortSignal,
) {
  const data = await collectManagedReadingExport(
    provider,
    clientId,
    sessionId,
    signal,
  );
  signal.throwIfAborted();
  const blob = new Blob([renderManagedReadingExport(data, format)], {
    type:
      format === 'html'
        ? 'text/html;charset=utf-8'
        : 'text/markdown;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${data.session.title.replace(/[^\p{L}\p{N} _-]/gu, '_').slice(0, 80) || 'session'}-${sessionId.slice(0, 8)}.${format}`;
  link.addEventListener('click', (event) => event.stopPropagation(), {
    once: true,
  });
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
