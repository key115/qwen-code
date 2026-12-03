import type {
  WebShellFootnotePreviewMount,
  WebShellFootnotePreviewInfo,
} from '../customization';

// 【補足】このファイルの役割: 埋め込み先ホストが用意する「独自の脚注プレビュー」のデモ実装。
// footnote-citation-demo.tsx が ?preview=custom のとき markdown.mountFootnotePreview に渡す。
// Web Shell は脚注ホバー時などにプレビュー用コンテナ要素を用意してこの関数を呼び、
// 返されたハンドルの update()（表示内容の更新）と dispose()（後始末）を使う。
// React を使わず素の DOM API で組み立てるのは、ホストが任意の UI 技術で実装できることを示すため【推測】。
// web-shell.footnotes.spec.ts が data-* 属性（mountId / mountWidth / index / ids）を見て
// マウント回数・幅・表示中の脚注を検証する。

// 【補足】マウントごとに増える連番。再マウントされたかどうかをテストで判別するのに使う。

let nextMountId = 0;

export const mountDemoFootnotePreview: WebShellFootnotePreviewMount = (
  container,
  initial,
) => {
  // 【補足】グローバルの document ではなくコンテナの ownerDocument を使う。
  // Shadow DOM や別ドキュメント（iframe 等）に描画される場合にも正しく要素を作るため。
  const document = container.ownerDocument;
  const content = document.createElement('article');
  content.dataset['demoPreviewContent'] = '';
  content.dataset['mountId'] = String(++nextMountId);
  content.dataset['mountWidth'] = String(container.clientWidth);
  Object.assign(content.style, {
    borderLeft: '3px solid #879af0',
    padding: '4px 0 4px 12px',
    display: 'grid',
    gap: '10px',
  });
  const label = document.createElement('div');
  label.style.cssText = 'font-size:11px;color:#9aa6d7;letter-spacing:.04em';
  label.textContent = '宿主自定义内容';
  const source = document.createElement('div');
  source.style.cssText = 'font-size:12px;opacity:.7';
  const title = document.createElement('div');
  title.style.cssText = 'font-size:16px;line-height:1.5';
  const summary = document.createElement('p');
  summary.style.cssText = 'margin:0;font-size:13px;line-height:1.7';
  const details = document.createElement('pre');
  details.style.cssText =
    'margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px;opacity:.7';
  details.hidden = true;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = '查看脚注原文';
  toggle.style.cssText =
    'justify-self:start;font-size:12px;color:#a9b9ff;cursor:pointer';
  const onToggle = () => {
    details.hidden = !details.hidden;
    toggle.textContent = details.hidden ? '查看脚注原文' : '收起脚注原文';
  };
  toggle.addEventListener('click', onToggle);
  content.append(label, source, title, summary, toggle, details);
  container.append(content);
  // 【補足】表示内容の更新。sourceLink は Web Shell が管理する要素なので、
  // 中身を作り直さずそのまま配置する（replaceChildren で差し込む）。
  const update = (info: WebShellFootnotePreviewInfo) => {
    content.dataset['index'] = String(info.index);
    content.dataset['ids'] = info.footnotes.map((note) => note.id).join(',');
    source.textContent = info.sourceLabel;
    title.replaceChildren(info.sourceLink);
    summary.textContent = info.footnote.summary;
    details.textContent = info.footnote.definitionMarkdown;
  };
  update(initial);
  // 【補足】ハンドルを返す。dispose ではイベントリスナー解除と DOM 削除を行い、リークを防ぐ。
  return {
    update,
    dispose() {
      toggle.removeEventListener('click', onToggle);
      content.remove();
    },
  };
};
