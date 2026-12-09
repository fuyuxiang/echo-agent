import { describe, it, expect, beforeEach, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import {
  normalizePath,
  joinStoragePath,
  registerStorageProvider,
  unregisterStorageProvider,
  listStorageProviders,
  getStorageProvider,
  resetStorageProviders,
  hydrateStorageProviders,
  createTauriWebDavProvider,
  type StorageProvider,
} from "../cloud-storage";

describe("路径操作", () => {
  it("normalizePath 确保前导 / + 去多余斜杠", () => {
    expect(normalizePath("a/b")).toBe("/a/b");
    expect(normalizePath("/a//b/")).toBe("/a/b");
    expect(normalizePath("\\a\\b")).toBe("/a/b");
    expect(normalizePath("/")).toBe("/");
  });
  it("joinStoragePath", () => {
    expect(joinStoragePath("/base", "sub")).toBe("/base/sub");
    expect(joinStoragePath("/base/", "/sub/")).toBe("/base/sub");
  });
});

describe("provider 注册表", () => {
  beforeEach(resetStorageProviders);

  const provider = (id: string, enabled = true): StorageProvider => ({
    id,
    label: id,
    isEnabled: () => enabled,
    list: async () => [],
    readText: async () => null,
    writeText: async () => true,
    createText: async () => true,
    delete: async () => true,
    makeDir: async () => true,
  });

  it("注册后可列出", () => {
    registerStorageProvider(provider("webdav"));
    registerStorageProvider(provider("local", false));
    expect(listStorageProviders()).toEqual([{ id: "webdav", label: "webdav" }]);
  });
  it("同 id 不重复", () => {
    registerStorageProvider(provider("a"));
    registerStorageProvider(provider("a"));
    expect(listStorageProviders()).toHaveLength(1);
  });
  it("getStorageProvider 按 id 取(仅启用)", () => {
    registerStorageProvider(provider("a"));
    registerStorageProvider(provider("b", false));
    expect(getStorageProvider("a")?.id).toBe("a");
    expect(getStorageProvider("b")).toBeNull();
  });
  it("unregister 移除", () => {
    registerStorageProvider(provider("a"));
    expect(unregisterStorageProvider("a")).toBe(true);
    expect(listStorageProviders()).toHaveLength(0);
    expect(unregisterStorageProvider("nope")).toBe(false);
  });
  it("重新读取配置会撤销已移除的原生存储源，保留其他注册的源", async () => {
    registerStorageProvider(createTauriWebDavProvider({
      id: "removed-dav", label: "旧 WebDAV", kind: "webdav", enabled: true,
      baseUrl: "https://dav.example.com",
    }));
    registerStorageProvider(provider("custom-source"));
    vi.mocked(invoke).mockResolvedValueOnce([]);

    await hydrateStorageProviders();

    expect(getStorageProvider("removed-dav")).toBeNull();
    expect(listStorageProviders()).toEqual([{ id: "custom-source", label: "custom-source" }]);
  });

  it("新建文本和保存已打开文件使用不同 IPC", async () => {
    const dav = createTauriWebDavProvider({
      id: "dav", label: "WebDAV", kind: "webdav", enabled: true, baseUrl: "https://dav.example.com",
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    await dav.createText("/new.md", "new");
    expect(invoke).toHaveBeenLastCalledWith("storage_create_text", { id: "dav", path: "/new.md", content: "new" });
    await dav.writeText("/new.md", "edited");
    expect(invoke).toHaveBeenLastCalledWith("storage_write_text", { id: "dav", path: "/new.md", content: "edited" });
  });
});
