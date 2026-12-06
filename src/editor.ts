import { Annotation, Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { classHighlighter } from "@lezer/highlight";
import { languageFor } from "./lang";

export interface Editor {
  view: EditorView;
  /** Replace the document. Resets undo history and scroll. */
  load(path: string, text: string, opts: { wrap: boolean }): Promise<void>;
  /** Replace the document but keep the scroll position (used for reloads from disk). */
  reload(text: string): void;
  setEditable(on: boolean): void;
  toggleWrap(): boolean;
  find(): void;
  text(): string;
}

/** Marks document changes that came from disk rather than from the user. */
const external = Annotation.define<boolean>();

export function createEditor(parent: HTMLElement, onChange: () => void): Editor {
  const language = new Compartment();
  const editable = new Compartment();
  const wrap = new Compartment();
  let wrapping = false;
  let loadToken = 0;

  const readOnlyExt = (on: boolean): Extension => [
    EditorState.readOnly.of(!on),
    EditorView.editable.of(true), // keep the cursor + selection usable while reading
    on ? [highlightActiveLine(), highlightActiveLineGutter()] : [],
  ];

  const base: Extension = [
    lineNumbers(),
    foldGutter({ openText: "⌄", closedText: "›" }),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    rectangularSelection(),
    indentOnInput(),
    bracketMatching(),
    highlightSelectionMatches(),
    syntaxHighlighting(classHighlighter),
    search({ top: true }),
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap, indentWithTab]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && !u.transactions.some((t) => t.annotation(external))) onChange();
    }),
  ];

  const makeState = (doc: string) =>
    EditorState.create({
      doc,
      extensions: [
        base,
        language.of([]),
        editable.of(readOnlyExt(false)),
        wrap.of(wrapping ? EditorView.lineWrapping : []),
      ],
    });

  const view = new EditorView({ parent, state: makeState("") });

  return {
    view,
    async load(path, text, opts) {
      const token = ++loadToken;
      wrapping = opts.wrap;
      view.setState(makeState(text));
      view.scrollDOM.scrollTop = 0;
      const desc = languageFor(path);
      if (!desc) return;
      const support = desc.support ?? (await desc.load().catch(() => null));
      // Another file may have been opened while the grammar was loading.
      if (support && token === loadToken) view.dispatch({ effects: language.reconfigure(support) });
    },
    reload(text) {
      const top = view.scrollDOM.scrollTop;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        annotations: [external.of(true), Transaction.addToHistory.of(false)],
      });
      view.scrollDOM.scrollTop = top;
    },
    setEditable(on) {
      view.dispatch({ effects: editable.reconfigure(readOnlyExt(on)) });
      if (on) view.focus();
    },
    toggleWrap() {
      wrapping = !wrapping;
      view.dispatch({ effects: wrap.reconfigure(wrapping ? EditorView.lineWrapping : []) });
      return wrapping;
    },
    find() {
      openSearchPanel(view);
    },
    text: () => view.state.doc.toString(),
  };
}
