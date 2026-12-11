import { Annotation, Compartment, EditorSelection, EditorState, RangeSet, StateEffect, StateField, Transaction, type Extension } from "@codemirror/state";
import {
  EditorView,
  GutterMarker,
  gutter,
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
import type { Hunk } from "./fs";

export interface Editor {
  view: EditorView;
  /** Replace the document. Resets undo history and scroll. */
  load(path: string, text: string, opts: { wrap: boolean }): Promise<void>;
  /** The whole editor state (document, undo history, selection) for parking a tab. */
  snapshot(): { state: EditorState; scroll: number };
  /** Bring back a state taken with `snapshot`. */
  restore(snap: { state: EditorState; scroll: number }): void;
  /** Replace the document but keep the scroll position (used for reloads from disk). */
  reload(text: string): void;
  setEditable(on: boolean): void;
  toggleWrap(): boolean;
  find(): void;
  /** Show which lines differ from git HEAD. */
  setGitHunks(hunks: Hunk[]): void;
  /** Select `len` characters at character column `col` of a 1-based line and center it. */
  goto(line: number, col: number, len: number): void;
  text(): string;
}

/** Marks document changes that came from disk rather than from the user. */
const external = Annotation.define<boolean>();

class GitMarker extends GutterMarker {
  constructor(readonly kind: Hunk["kind"]) {
    super();
    this.elementClass = `cm-git-${kind}`;
  }
  eq(other: GitMarker) {
    return other.kind === this.kind;
  }
}
const gitMarkers = { added: new GitMarker("added"), modified: new GitMarker("modified"), deleted: new GitMarker("deleted") };

const setGit = StateEffect.define<RangeSet<GutterMarker>>();
const gitField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setGit)) return e.value;
    return value.map(tr.changes);
  },
});
const gitGutter: Extension = [
  gitField,
  gutter({ class: "cm-git-gutter", markers: (v) => v.state.field(gitField) }),
];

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
    gitGutter,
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
    snapshot() {
      return { state: view.state, scroll: view.scrollDOM.scrollTop };
    },
    restore(snap) {
      loadToken++; // drop any grammar still loading for the previous file
      view.setState(snap.state);
      wrapping = wrap.get(snap.state) === EditorView.lineWrapping;
      requestAnimationFrame(() => (view.scrollDOM.scrollTop = snap.scroll));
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
    setGitHunks(hunks) {
      const doc = view.state.doc;
      const ranges = [];
      for (const h of hunks) {
        for (let n = h.start; n <= Math.min(h.end, doc.lines); n++) {
          ranges.push(gitMarkers[h.kind].range(doc.line(n).from));
        }
      }
      view.dispatch({ effects: setGit.of(RangeSet.of(ranges, true)) });
    },
    goto(line, col, len) {
      const doc = view.state.doc;
      const l = doc.line(Math.max(1, Math.min(line, doc.lines)));
      // Columns count characters; CodeMirror offsets count UTF-16 units (emoji are 2).
      const chars = [...l.text];
      const from = l.from + chars.slice(0, col).join("").length;
      const to = from + chars.slice(col, col + len).join("").length;
      view.dispatch({
        selection: EditorSelection.single(from, to),
        effects: EditorView.scrollIntoView(from, { y: "center" }),
      });
    },
    text: () => view.state.doc.toString(),
  };
}
