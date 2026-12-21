import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { Schema, type Node } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { baseKeymap } from "@tiptap/pm/commands";
import { history, redo, undo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";

const schema = new Schema({ nodes: {
  doc: { content: "prompt" },
  prompt: {
    content: "inline*",
    whitespace: "pre",
    toDOM: () => ["div", 0],
  },
  text: { group: "inline" },
  skill: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: { command: {}, label: {} },
    leafText: node => node.attrs.command,
    toDOM: node => ["span", { class: "echo-composer__skill", title: node.attrs.command },
      ["span", { class: "echo-composer__skill-icon", "aria-hidden": "true" }],
      ["span", { class: "echo-composer__skill-label" }, node.attrs.label],
    ],
  },
} });

export function* skillReferences(text: string, labels: ReadonlyMap<string, string>) {
  for (const match of text.matchAll(/(?:^|[\t\n\r ])(\/[^\s/]+)(?=\s|$)/g)) {
    const command = match[1];
    const label = labels.get(command.toLowerCase());
    if (label) yield { start: match.index + match[0].length - command.length, command, label };
  }
}

function createDoc(text: string, labels: ReadonlyMap<string, string>) {
  const nodes: Node[] = [];
  let previous = 0;
  for (const { start, command, label } of skillReferences(text, labels)) {
    if (start > previous) nodes.push(schema.text(text.slice(previous, start)));
    nodes.push(schema.nodes.skill.create({ command, label }));
    previous = start + command.length;
  }
  if (previous < text.length) nodes.push(schema.text(text.slice(previous)));
  return schema.nodes.doc.create(null, schema.nodes.prompt.create(null, nodes));
}

function textOffset(doc: Node, position: number) {
  return doc.textBetween(1, Math.max(1, position)).length;
}

function textPosition(doc: Node, offset: number) {
  let position = 1;
  let remaining = offset;
  for (const node of doc.firstChild!.children) {
    if (remaining <= 0) break;
    if (node.isText && remaining < node.nodeSize) return position + remaining;
    remaining -= node.isText ? node.nodeSize : node.attrs.command.length;
    position += node.nodeSize;
  }
  return position;
}

// The runtime recognizes whitespace-delimited slash references. Preserve
// their boundaries when typing or pasting immediately beside a skill node.
const skillBoundaries = new Plugin({
  appendTransaction(transactions, _oldState, state) {
    if (!transactions.some(transaction => transaction.docChanged)) return null;
    const change = state.tr;
    let previous: Node | undefined;
    state.doc.firstChild!.forEach((node, offset) => {
      if (previous && (!node.isText || !previous.isText)
        && !/^\s/.test(node.text ?? "") && !/\s$/.test(previous.text ?? "")) {
        change.insertText(" ", change.mapping.map(offset + 1));
      }
      previous = node;
    });
    return change.docChanged ? change : null;
  },
});

export interface ComposerSkillEditorHandle {
  element: () => HTMLElement | undefined;
  selection: () => [number, number];
  setSelection: (start: number, end: number) => void;
  insertText: (text: string) => void;
}

interface Props {
  value: string;
  labels: ReadonlyMap<string, string>;
  disabled: boolean;
  inputLabel: string;
  describedBy?: string;
  placeholder: string;
  onChange: (text: string) => void;
  onSelect: (offset: number, afterSkill: boolean) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  onPaste: (event: ClipboardEvent) => void;
}

export const ComposerSkillEditor = forwardRef<ComposerSkillEditorHandle, Props>(function ComposerSkillEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const current = useRef(props);
  current.current = props;

  useImperativeHandle(ref, () => ({
    element: () => editor.current?.dom,
    selection: () => {
      const state = editor.current?.state;
      return state ? [textOffset(state.doc, state.selection.from), textOffset(state.doc, state.selection.to)] : [0, 0];
    },
    setSelection: (start, end) => {
      const view = editor.current;
      if (!view) return;
      const { doc, tr, selection } = view.state;
      const next = TextSelection.create(doc, textPosition(doc, start), textPosition(doc, end));
      if (!selection.eq(next)) view.dispatch(tr.setSelection(next).scrollIntoView());
    },
    insertText: text => {
      const view = editor.current;
      if (view) view.dispatch(view.state.tr.insertText(text).scrollIntoView());
    },
  }), []);

  useLayoutEffect(() => {
    const view = new EditorView({ mount: host.current! }, {
      state: EditorState.create({
        doc: createDoc(current.current.value, current.current.labels),
        plugins: [skillBoundaries, history(), keymap({ "Mod-z": undo, "Mod-Shift-z": redo, "Mod-y": redo }), keymap(baseKeymap)],
      }),
      editable: () => !current.current.disabled,
      handleDOMEvents: {
        keydown: (view, event) => {
          if (current.current.disabled) return true;
          current.current.onKeyDown(event);
          if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || view.composing) return event.defaultPrevented;
          if (event.key === "Enter") {
            event.preventDefault();
            view.dispatch(view.state.tr.insertText("\n").scrollIntoView());
            return true;
          }
          const { doc, selection, tr } = view.state;
          if (event.key === "Backspace" && selection.empty && !event.metaKey && !event.ctrlKey && !event.altKey) {
            const { $from } = selection;
            const before = $from.nodeBefore;
            const afterSpace = before?.text?.endsWith(" ") ? doc.resolve($from.pos - 1).nodeBefore : undefined;
            const skill = before?.type === schema.nodes.skill ? before : afterSpace;
            if (skill?.type === schema.nodes.skill) {
              event.preventDefault();
              view.dispatch(tr.delete($from.pos - (skill === before ? 1 : 2), $from.pos).scrollIntoView());
              return true;
            }
          }
          return false;
        },
        paste: (view, event) => {
          if (current.current.disabled) return true;
          current.current.onPaste(event);
          if (event.defaultPrevented || !event.clipboardData) return event.defaultPrevented;
          event.preventDefault();
          const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
          if (text) view.dispatch(view.state.tr.insertText(text).scrollIntoView());
          return true;
        },
        drop: (_view, event) => event.dataTransfer?.types.includes("application/x-echo-paths") ?? false,
      },
      dispatchTransaction(transaction) {
        const state = view.state.apply(transaction);
        view.updateState(state);
        if (transaction.getMeta("composerSync")) return;
        if (transaction.docChanged) current.current.onChange(state.doc.textContent);
        const { $from } = state.selection;
        current.current.onSelect(textOffset(state.doc, $from.pos), $from.nodeBefore?.type === schema.nodes.skill);
      },
    });
    editor.current = view;
    return () => { editor.current = null; view.destroy(); };
  }, []);

  const empty = !props.value;
  useLayoutEffect(() => {
    editor.current!.setProps({ attributes: {
      class: "echo-composer__input echo-composer__input--skills",
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": props.inputLabel,
      ...(props.describedBy && { "aria-describedby": props.describedBy }),
      "aria-disabled": String(props.disabled),
      "aria-placeholder": props.placeholder,
      "data-placeholder": props.placeholder,
      "data-empty": String(empty),
      tabindex: props.disabled ? "-1" : "0",
    } });
  }, [props.disabled, props.inputLabel, props.describedBy, props.placeholder, empty]);

  const previousLabels = useRef(props.labels);
  useLayoutEffect(() => {
    const view = editor.current!;
    const { state } = view;
    const labelsChanged = previousLabels.current !== props.labels;
    previousLabels.current = props.labels;
    if (props.value === state.doc.textContent && !labelsChanged) return;
    const doc = createDoc(props.value, props.labels);
    const change = state.tr.replaceWith(0, state.doc.content.size, doc.content);
    const start = textOffset(state.doc, state.selection.from);
    const end = textOffset(state.doc, state.selection.to);
    change.setSelection(TextSelection.create(change.doc, textPosition(change.doc, start), textPosition(change.doc, end)));
    view.dispatch(change.setMeta("composerSync", true).setMeta("addToHistory", false));
  }, [props.value, props.labels]);

  return <div ref={host} />;
});
