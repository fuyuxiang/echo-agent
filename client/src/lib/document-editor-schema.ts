import { getSchema } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import TextAlign from '@tiptap/extension-text-align';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { DocumentNode } from './document-model';

export function documentEditorExtensions() {
  return [
    StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false } }),
    TableKit.configure({ table: { resizable: false, allowTableNodeSelection: true } }),
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
  ];
}

export function editorSelectionText(doc: ProseMirrorNode, from = 0, to = doc.content.size): string {
  return doc.textBetween(from, to, '\n');
}

export function documentSelectionText(document: DocumentNode): string {
  const doc = getSchema(documentEditorExtensions()).nodeFromJSON(document);
  return editorSelectionText(doc);
}

export function matchesDocumentComment(document: DocumentNode, anchor: { from: number; to: number; block: number }, quote: string): boolean {
  const doc = getSchema(documentEditorExtensions()).nodeFromJSON(document);
  return anchor.from >= 1 && anchor.to > anchor.from && anchor.to <= doc.content.size &&
    doc.resolve(anchor.from).index(0) + 1 === anchor.block && editorSelectionText(doc, anchor.from, anchor.to) === quote;
}
