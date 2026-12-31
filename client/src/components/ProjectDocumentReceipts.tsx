import { useState } from "react";
import { InlineButton } from "./Button";
import { ChevronRight } from "lucide-react";
import type { ProjectChatMessage, ProjectDocumentReceipt } from "@/lib/project-conversation";
import { pageList } from "../../scripts/vendor/echo-document-core/scope";
import "@/styles/project-document-receipts.css";

// Some older errors contain a provider endpoint. Only display user-facing descriptions.
const endpoint = /:\/\/|localhost|\b[\w.-]+:\d+|\b(?:\d+\.){3}\d+|\.(?:internal|local|intra|com|net|org|cn)\b/i;

function imageStatus(image: ProjectDocumentReceipt["images"][number], standalone: boolean) {
  const page = image.page > 0 ? `第 ${image.page} 页` : "";
  const whole = image.form === "pageImage";
  const name = whole ? page + "整页图" : standalone ? "原图" : page + "嵌图";
  if (!image.prepared) return name + (whole ? " · 未生成" : " · 未准备");
  const prepared = whole ? "已生成" : "已准备";
  const result = !image.sent ? "未确认送达" : image.checked ? "主模型已接收 · 已核对" : "主模型已接收 · 未核对";
  return [name, prepared, result].join(" · ");
}

export function ProjectDocumentReceipts({ message, history }: {
  message: ProjectChatMessage;
  history: ReadonlyMap<string, ProjectChatMessage>;
}) {
  const [expanded, setExpanded] = useState(false);
  if (message.author.kind !== "echo" || !message.attachmentAnalysis || message.retracted || message.missingDocuments) return null;
  const items = message.documentReceipts?.flatMap(receipt => {
    const source = history.get(receipt.messageId);
    if (!source || source.retracted || source.missingDocuments || source.revision !== receipt.revision) return [];
    const file = source.files?.find(item => item.id === receipt.fileId);
    return file ? [{file, receipt}] : [];
  });
  if (!items?.length) return null;

  return <div className="project-document-receipts">
    <InlineButton type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <ChevronRight size={14} aria-hidden="true" />阅读详情 · {items.length} 份附件
    </InlineButton>
    {expanded && items.map(({file, receipt}) => {
      const {revision, model, requestedPages, textPages, textLocations, textSent} = receipt;
      const location = textPages.length ? `第 ${pageList(textPages)} 页` : "";
      const gaps = [...new Set(receipt.gaps.filter(note => !endpoint.test(note)))];
      return <section key={file.id}>
        <strong>{file.name}</strong>
        <div>来源消息版本 {revision}{model && !endpoint.test(model) && ` · ${model}`}
          {!!requestedPages?.length && ` · 限定第 ${pageList(requestedPages)} 页`}</div>
        {(textSent || location || !!textLocations?.length) &&
          <div>{location}文字 · {textSent ? "主模型已接收" : "未确认送达"}</div>}
        {!!textLocations?.length && <div>{textLocations.join("、")}</div>}
        {receipt.images.map((image, i) => <div key={i}>{imageStatus(image, file.mime.startsWith("image/"))}</div>)}
        {!!gaps.length && <ul>{gaps.map(gap => <li key={gap}>{gap}</li>)}</ul>}
      </section>;
    })}
  </div>;
}
