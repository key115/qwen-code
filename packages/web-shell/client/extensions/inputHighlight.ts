// 【補足】このファイルの役割: web-shell の入力欄（CodeMirror 6 エディタ）で、入力中のテキストを
// 色分け表示する拡張機能（extension）を提供する。
// - 行頭の `/command` をスラッシュコマンドとして強調し、引数のヒント（薄字のプレースホルダー）を後ろに表示
// - `@path` 形式のトークン（ファイル参照など）を強調
// - バッククォートで囲んだ `inline code` を強調
// hooks/useComposerCore.ts が inputHighlight() と inputHighlightTheme をエディタ拡張に登録して使う。
// 【補足】CodeMirror の「デコレーション（Decoration）」は文書の内容を変えずに見た目だけを付ける仕組み。
import {
  ViewPlugin,
  Decoration,
  EditorView,
  WidgetType,
} from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { RangeSetBuilder } from '@codemirror/state';
import type { CommandInfo } from '../adapters/types';
import { getSlashCommandArgumentHint } from '../completions/slashCompletion';
import type { SkillInfo } from '../completions/slashCompletion';
import type { WebShellLanguage } from '../i18n';

const slashDeco = Decoration.mark({ class: 'cm-input-slash' });
const atDeco = Decoration.mark({ class: 'cm-input-at' });
const backtickDeco = Decoration.mark({ class: 'cm-input-code' });

// 【補足】スラッシュコマンドの後ろに挿入する引数ヒント用のウィジェット（文書外の DOM 要素）。
// eq() が true を返すと CodeMirror は DOM を作り直さずに再利用する。
// ignoreEvent() が true なので、ヒント上のマウス操作などはエディタに渡されない（実体は文字ではないため）。
// 【補足】`constructor(private readonly text: string)` は TypeScript のパラメータプロパティで、
// 引数宣言と同時に private readonly フィールドを定義・代入する（Java なら field 宣言 + this.text = text に相当）。
class SlashArgumentHintWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: SlashArgumentHintWidget) {
    return other.text === this.text;
  }

  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-input-slash-argument-hint';
    span.textContent = this.text;
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

// 【補足】画面に見えている範囲（view.visibleRanges）の行だけを走査してデコレーションを作る。
// 長い入力でも可視行だけ処理するので軽い。手順:
// 1. 可視範囲ごとに行を走査（複数範囲で同じ行を二重処理しないよう lastProcessedLine で除外）
// 2. 各パターンに一致した範囲を ranges 配列に集める
// 3. RangeSetBuilder は「開始位置の昇順」で追加する必要があるため、最後にソートしてから add する
// コマンド一覧・言語・スキル名は `??=`（null/undefined のときだけ代入）で遅延取得し、
// スラッシュ行が無ければゲッターを呼ばない。
export function buildInputHighlightDecorations(
  view: EditorView,
  getCommands: () => CommandInfo[],
  getLanguage: () => WebShellLanguage,
  getSkills: () => readonly SkillInfo[] = () => [],
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const ranges: Array<{ from: number; to: number; deco: Decoration }> = [];
  let lastProcessedLine = 0;
  let commands: CommandInfo[] | null = null;
  let language: WebShellLanguage | null = null;
  let skillNames: ReadonlySet<string> | null = null;

  for (const visibleRange of view.visibleRanges) {
    const firstLine = doc.lineAt(visibleRange.from).number;
    const lastLine = doc.lineAt(visibleRange.to).number;
    for (let i = firstLine; i <= lastLine; i++) {
      if (i <= lastProcessedLine) continue;
      lastProcessedLine = i;
      const line = doc.line(i);
      const text = line.text;
      const offset = line.from;

      // /command at start of line
      // 行頭の /command
      // 【補足】最初の空白までをコマンド名として強調する。getSlashCommandArgumentHint がそのコマンドの
      // 引数ヒントを返したら、行末に side: 1（カーソルより後ろ側）のウィジェットとして差し込む。
      if (text.startsWith('/')) {
        const end = text.indexOf(' ');
        const slashEnd = end === -1 ? text.length : end;
        ranges.push({ from: offset, to: offset + slashEnd, deco: slashDeco });
        commands ??= getCommands();
        language ??= getLanguage();
        skillNames ??= new Set(
          getSkills().map((skill) => skill.name.toLowerCase()),
        );
        const argumentHint = getSlashCommandArgumentHint(
          text,
          commands,
          language,
          skillNames,
        );
        if (argumentHint) {
          const prefix = text.endsWith(' ') ? '' : ' ';
          ranges.push({
            from: offset + text.length,
            to: offset + text.length,
            deco: Decoration.widget({
              widget: new SlashArgumentHintWidget(`${prefix}${argumentHint}`),
              side: 1,
            }),
          });
        }
      }

      // @path tokens
      // @path 形式のトークン
      // 【補足】`@` から次の空白までを 1 トークンとみなす。g フラグ付き正規表現の exec() を
      // null になるまで繰り返すのは、JavaScript で全一致を列挙する定番の書き方。
      const atRe = /@[^\s]+/g;
      let m: RegExpExecArray | null;
      while ((m = atRe.exec(text)) !== null) {
        ranges.push({
          from: offset + m.index,
          to: offset + m.index + m[0].length,
          deco: atDeco,
        });
      }

      // `inline code`
      // バッククォートで囲んだインラインコード
      const codeRe = /`[^`]+`/g;
      while ((m = codeRe.exec(text)) !== null) {
        ranges.push({
          from: offset + m.index,
          to: offset + m.index + m[0].length,
          deco: backtickDeco,
        });
      }
    }
  }

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  for (const { from, to, deco } of ranges) {
    builder.add(from, to, deco);
  }

  return builder.finish();
}

// 【補足】ViewPlugin（エディタビューに紐づく状態付きプラグイン）を生成する。引数はゲッター関数で受け取り、
// コマンド一覧などが後から変わっても毎回最新値を読めるようにしている。
// 文書の変更（docChanged）またはスクロール等による可視範囲の変化（viewportChanged）のときだけ再計算する。
export function inputHighlight(
  getCommands: () => CommandInfo[] = () => [],
  getLanguage: () => WebShellLanguage = () => 'en',
  getSkills: () => readonly SkillInfo[] = () => [],
) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildInputHighlightDecorations(
          view,
          getCommands,
          getLanguage,
          getSkills,
        );
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildInputHighlightDecorations(
            update.view,
            getCommands,
            getLanguage,
            getSkills,
          );
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    },
  );
}

// 【補足】上記デコレーションのクラスに対応するスタイル。baseTheme は優先度の低い既定テーマで、
// CSS 変数（--agent-blue-500 など）が無い環境では括弧内のフォールバック色が使われる。
export const inputHighlightTheme = EditorView.baseTheme({
  '.cm-input-slash': {
    color: 'var(--agent-blue-500, #4a9eff)',
    fontWeight: 'bold',
  },
  '.cm-input-at': {
    color: 'var(--success-color, #48bb78)',
  },
  '.cm-input-code': {
    background: 'rgba(255, 255, 255, 0.06)',
    borderRadius: '3px',
    color: 'var(--muted-foreground, #a0aec0)',
  },
  '.cm-input-slash-argument-hint': {
    color: 'color-mix(in srgb, var(--muted-foreground) 70%, transparent)',
    pointerEvents: 'none',
  },
});
