import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { AtMentionMenu, type AtMentionHandle } from "@/components/AtMentionMenu";

function renderMenu(filePaths: string[], query = "@", loading = false) {
  const ref = createRef<AtMentionHandle>();
  const anchor = createRef<HTMLDivElement>();
  const onPick = vi.fn();
  const menu = (paths: string[], text: string, pending: boolean) => (
    <>
      <div ref={anchor} />
      <AtMentionMenu ref={ref} anchorRef={anchor} text={text} cursor={text.length} filePaths={paths} loading={pending} onPick={onPick} />
    </>
  );
  const { rerender } = render(menu(filePaths, query, loading));
  return {
    onPick,
    update: (paths: string[], text = query, pending = loading) => rerender(menu(paths, text, pending)),
    key: (key: string) => {
      let handled: boolean | undefined;
      act(() => { handled = ref.current?.handleKeyDown({ key, preventDefault: vi.fn() }); });
      return handled;
    },
  };
}

const fileOptions = () => screen.getAllByRole("option").map((row) => row.getAttribute("title"));
const activeFile = () => screen.getByRole("option", { selected: true }).getAttribute("title");

describe("AtMentionMenu", () => {
  it("leaves ordinary text and unrelated keys alone", () => {
    const menu = renderMenu(["src/foo.ts"], "plain text");
    expect(screen.queryByTestId("at-menu")).not.toBeInTheDocument();
    expect(menu.key("Escape")).toBeUndefined();
    menu.update(["src/foo.ts"], "@");
    expect(menu.key("a")).toBe(false);
  });

  it("distinguishes scanning from an empty search without sending or picking on Enter", () => {
    const menu = renderMenu([], "@zzzz", true);
    expect(screen.getByRole("status")).toHaveTextContent("正在扫描工作区文件");
    expect(menu.key("Enter")).toBe(true);
    expect(menu.onPick).not.toHaveBeenCalled();
    menu.update(["src/foo.ts"], "@zzzz", false);
    expect(screen.getByRole("status")).toHaveTextContent("没有匹配的文件");
    expect(menu.key("Enter")).toBe(true);
    expect(menu.key("Tab")).toBe(false);
    expect(menu.onPick).not.toHaveBeenCalled();
  });

  it("keeps previously shown results and the selected file when the final sorted batch arrives", () => {
    const initial = Array.from({ length: 8 }, (_, index) => `root-${index + 1}.md`);
    const nested = Array.from({ length: 10 }, (_, index) => `01-notes/note-${index + 1}.md`);
    const menu = renderMenu(initial, "@", true);
    expect(screen.getByText("输入文件名或路径搜索")).toBeInTheDocument();
    expect(fileOptions()).toEqual(initial);
    expect(menu.key("ArrowDown")).toBe(true);
    expect(activeFile()).toBe("root-2.md");
    menu.update([...nested, ...initial], "@", false);

    expect(fileOptions()).toEqual(initial);
    expect(activeFile()).toBe("root-2.md");
    expect(menu.key("Enter")).toBe(true);
    expect(menu.onPick).toHaveBeenCalledWith("@root-2.md", "root-2.md");
    fireEvent.click(screen.getByRole("button", { name: "显示更多（10）" }));
    expect(fileOptions()).toEqual([...initial, ...nested.slice(0, 8)]);
    expect(activeFile()).toBe("root-2.md");
  });

  it("requires a new selection when the highlighted candidate is removed", () => {
    const menu = renderMenu(["root-a.md", "root-b.md"]);
    menu.update(["root-b.md"]);
    expect(screen.queryByRole("option", { selected: true })).not.toBeInTheDocument();
    expect(menu.key("Enter")).toBe(true);
    expect(menu.onPick).not.toHaveBeenCalled();
    menu.key("ArrowDown");
    expect(activeFile()).toBe("root-b.md");
    menu.key("Tab");
    expect(menu.onPick).toHaveBeenCalledWith("@root-b.md", "root-b.md");
  });

  it("dismisses the current query with Escape and ignores background updates until the query changes", () => {
    const menu = renderMenu([], "@", true);
    expect(menu.key("Escape")).toBe(true);
    expect(screen.queryByTestId("at-menu")).not.toBeInTheDocument();
    menu.update(["root-a.md"], "@", false);
    expect(screen.queryByTestId("at-menu")).not.toBeInTheDocument();
    expect(menu.key("Escape")).toBe(false);
    menu.update(["root-a.md"], "@rt-a", false);
    expect(activeFile()).toBe("root-a.md");
    expect(menu.key("Escape")).toBe(true);
    expect(screen.queryByTestId("at-menu")).not.toBeInTheDocument();
  });

  it("ranks exact and fuzzy filenames before path hits, and keeps the full path when selected", () => {
    const paths = ["notes/app/cover.txt", "src/AppConfig.ts", "lib/app", "src/MyApp.ts", "test/App.ts"];
    const menu = renderMenu(paths, "@APP");
    expect(fileOptions()).toEqual(["lib/app", "src/AppConfig.ts", "test/App.ts", "src/MyApp.ts", "notes/app/cover.txt"]);
    menu.update(paths, "@apcfg");
    expect(activeFile()).toBe("src/AppConfig.ts");
    fireEvent.click(screen.getByRole("option", { selected: true }));
    expect(menu.onPick).toHaveBeenCalledWith("@src/AppConfig.ts", "src/AppConfig.ts");
    menu.update(paths, "@tst/ap");
    expect(activeFile()).toBe("test/App.ts");
  });

  it("reveals the next group of matches when navigating past the last shown row", () => {
    const paths = Array.from({ length: 10 }, (_, index) => `note-${index + 1}.md`);
    const menu = renderMenu(paths);
    expect(menu.key("End")).toBe(true);
    expect(activeFile()).toBe("note-8.md");
    expect(menu.key("ArrowDown")).toBe(true);
    expect(fileOptions()).toEqual(paths);
    expect(activeFile()).toBe("note-9.md");
    menu.key("End");
    menu.key("ArrowDown");
    expect(activeFile()).toBe("note-1.md");
    menu.key("ArrowUp");
    expect(activeFile()).toBe("note-10.md");
  });

  it("lists matching members with files and preserves the chosen member ID", () => {
    const anchor = createRef<HTMLDivElement>();
    const onPick = vi.fn();
    render(
      <>
        <div ref={anchor} />
        <AtMentionMenu
          anchorRef={anchor}
          text="@for"
          cursor={4}
          filePaths={["src/form.tsx", "notes.md"]}
          members={[{ id: "1", name: "Format Expert" }, { id: "2", name: "Format Expert" }]}
          onPick={onPick}
        />
      </>,
    );
    const rows = screen.getAllByRole("option");
    expect(rows.map((row) => row.getAttribute("data-kind"))).toEqual(["member", "member", "file"]);
    expect(rows[2]).toHaveTextContent("src");
    fireEvent.click(rows[1]);
    expect(onPick).toHaveBeenCalledWith("@Format Expert", "2", "2");
  });
});
