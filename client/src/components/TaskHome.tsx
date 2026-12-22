import type { ComponentProps, ReactNode } from "react";
import { Composer } from "./Composer";

type TaskHomeProps = Omit<ComponentProps<typeof Composer>, "compact" | "homeLayout" | "showMeta" | "placeholder"> & {
  hidden?: boolean;
  beforeComposer?: ReactNode;
  afterComposer?: ReactNode;
  /** Files supplied by the host in addition to the composer's own attachments. */
  selectedFileCount?: number;
};

function homePlaceholder(attachmentCount: number): string {
  if (attachmentCount === 0) return "描述你的任务，/ 查找命令，@ 引用文件";
  return attachmentCount === 1 ? "如何处理此文件？" : "这些文件用来做什么？";
}

/** Home and project drafts share the same entry UI. Their owners supply the draft and execution scope. */
export function TaskHome({ hidden, beforeComposer, afterComposer, selectedFileCount = 0, ...composer }: TaskHomeProps) {
  return (
    <div className="home" hidden={hidden}>
      <div className="home__inner">
        <header className="home__header">
          <h1 className="home__title">今天想完成什么？</h1>
        </header>
        <section className="home__composer-area">
          {beforeComposer}
          <Composer
            {...composer}
            showMeta
            homeLayout
            placeholder={count => homePlaceholder(count + selectedFileCount)}
          />
          {afterComposer}
        </section>
      </div>
    </div>
  );
}
