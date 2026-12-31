/** The shared task reader only handles the formats in document_turn::supported. */
export function canReadTaskDocuments(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every(path => /\.(pdf|docx|xlsx|pptx|txt|csv|md)$/i.test(path));
}

export const taskDocumentFormats = "团队全文核对仅支持 PDF、Word、Excel、PowerPoint、CSV、TXT 和 Markdown";
