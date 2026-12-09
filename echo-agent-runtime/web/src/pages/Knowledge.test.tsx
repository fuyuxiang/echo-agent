import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Knowledge } from "./Knowledge";
import { ConfirmProvider } from "../components/ConfirmDialog";
import * as api from "../lib/api";
import { useCapabilitiesStore } from "../stores/capabilities";
import { useToastStore } from "../stores/toast";

const DOCS = {
  documents: [
    { path: "guide.md", size: 2048, modified: 0 },
    { path: "sub dir/nested doc.md", size: 1024, modified: 0 },
  ],
};

const STATUS = { documents: 2, chunks: 17, stale: true, last_rebuild: null };

function mockApi(admin: boolean, jobs: object[] = [], status: object = STATUS, documents: object = DOCS) {
  return vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
    if (path === "/capabilities") return { admin } as never;
    if (path === "/knowledge/documents") return documents as never;
    if (path === "/knowledge/status") return status as never;
    if (path === "/knowledge/jobs?limit=10") return { jobs } as never;
    return {} as never;
  });
}

function renderKnowledge() {
  return render(
    <ConfirmProvider>
      <Knowledge />
    </ConfirmProvider>,
  );
}

beforeEach(() => {
  useCapabilitiesStore.getState().reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Knowledge 页", () => {
  it("reports unsupported files from a partially successful upload", async () => {
    mockApi(true);
    const upload = vi.spyOn(api, "apiUpload").mockResolvedValue({
      uploaded: ["accepted.md"], rejected: ["rejected.exe"], job: { status: "queued" },
    });
    useToastStore.setState({ toasts: [] });
    const { container } = renderKnowledge();
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: {
      files: [new File(["ok"], "accepted.md"), new File(["bad"], "rejected.exe")],
    } });
    await waitFor(() => expect(upload).toHaveBeenCalled());
    await waitFor(() => expect(useToastStore.getState().toasts.some((toast) => toast.message.includes("rejected.exe"))).toBe(true));
  });
  it("状态行读的是后端真实字段,不再恒为 0", async () => {
    mockApi(true);
    renderKnowledge();

    expect(await screen.findByText(/已索引 2 篇 · 17 个片段/)).toBeInTheDocument();
    expect(screen.getByText(/最后重建: 从未/)).toBeInTheDocument();
    expect(screen.getByText(/索引已过期/)).toBeInTheDocument();
  });

  it("reports files without searchable text when the index rebuild completes", async () => {
    mockApi(true, [{ id: "import-1", action: "upload", status: "completed", result: {
      documents: 4, indexed_documents: 2, unindexed_documents: 2,
    } }]);
    renderKnowledge();

    expect(await screen.findByText(/有 2 个文件没有可供检索的文本/)).toBeInTheDocument();
  });

  it("shows semantic degradation and the affected file without job history", async () => {
    mockApi(true, [], {
      ...STATUS, unindexed_documents: 1,
      semantic: { status: "degraded", indexed_chunks: 0, total_chunks: 17 },
    }, {
      documents: [{ path: "scan.pdf", size: 4096, modified: 0, index_state: "no_searchable_text" }],
    });
    renderKnowledge();
    expect(await screen.findByText(/语义索引只覆盖 0 \/ 17 个片段/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重建索引/ })).toBeEnabled();
    expect(await screen.findByText(/扫描件可先进行文字识别/)).toBeInTheDocument();
  });

  it("非 admin 令牌下禁用上传、删除与重建", async () => {
    mockApi(false);
    renderKnowledge();

    await waitFor(() => expect(screen.getByText("guide.md")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /上传文档/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除文档 guide.md" })).toBeDisabled();
    // rebuild 会重读全部文档并重算向量、且重写其他调用方正在查询的索引，
    // 已与 upload/delete 一同收口到 _admin_guard，因此这里也必须禁用。
    expect(screen.getByRole("button", { name: /重建索引/ })).toBeDisabled();
    expect(screen.getAllByText(/需要管理员令牌/).length).toBeGreaterThan(0);
  });

  it("admin 令牌下上传、删除与重建都可用", async () => {
    mockApi(true);
    renderKnowledge();

    await waitFor(() => expect(screen.getByText("guide.md")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /上传文档/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "删除文档 guide.md" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /重建索引/ })).toBeEnabled();
  });

  it("删除确认里说明会重建整库,取消则不发请求", async () => {
    const spy = mockApi(true);
    renderKnowledge();

    fireEvent.click(await screen.findByRole("button", { name: "删除文档 guide.md" }));
    expect(await screen.findByText(/重建整个知识库索引/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(spy).not.toHaveBeenCalledWith(
        "/knowledge/documents/guide.md",
        expect.anything(),
      ),
    );
  });

  it("嵌套路径逐段编码,保留真实斜杠", async () => {
    const spy = mockApi(true);
    renderKnowledge();

    fireEvent.click(
      await screen.findByRole("button", { name: "删除文档 sub dir/nested doc.md" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "删除" }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        "/knowledge/documents/sub%20dir/nested%20doc.md?background=true",
        { method: "DELETE" },
      ),
    );
  });

  it("删除任务入队后刷新文档与任务，完成状态由实时事件刷新", async () => {
    const spy = mockApi(true);
    renderKnowledge();

    fireEvent.click(await screen.findByRole("button", { name: "删除文档 guide.md" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除" }));

    await waitFor(() => {
      const documentCalls = spy.mock.calls.filter((c) => c[0] === "/knowledge/documents");
      const jobCalls = spy.mock.calls.filter((c) => c[0] === "/knowledge/jobs?limit=10");
      expect(documentCalls.length).toBeGreaterThan(1);
      expect(jobCalls.length).toBeGreaterThan(1);
    });
  });
});
