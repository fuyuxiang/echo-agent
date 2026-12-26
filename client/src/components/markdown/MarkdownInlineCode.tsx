import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { MarkdownConfig, PathType } from "./types";
import { detectPath, truncatePathDisplay } from "./utils/path-detector";

type Props = {
  children?: ReactNode;
  rawCode?: string;
  showingFindHits?: boolean;
  className?: string;
  pathClickHandler?: MarkdownConfig["pathClickHandler"];
  resolveCode?: MarkdownConfig["resolveCode"];
  openCodeLink?: MarkdownConfig["openCodeLink"];
  openFilePreview?: MarkdownConfig["openFilePreview"];
  requestId?: string;
  cwd?: string;
  renderPathIcon?: MarkdownConfig["renderInlineCodePathIcon"];
};

const resolvedTypeCache = new Map<string, PathType>();
const resolvingPromiseCache = new Map<string, Promise<PathType>>();

function getCacheKey(requestId: string, cwd: string | undefined, code: string) {
  return JSON.stringify([requestId, cwd, code]);
}

function childrenToCode(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(childrenToCode).join("");
  return String(children ?? "");
}

export const MarkdownInlineCode = memo(function MarkdownInlineCode({
  children,
  rawCode,
  showingFindHits = false,
  className = "",
  pathClickHandler,
  resolveCode,
  openCodeLink,
  openFilePreview,
  requestId,
  cwd,
  renderPathIcon,
}: Props) {
  const code = useMemo(() => rawCode ?? childrenToCode(children), [rawCode, children]);

  const pathDetection = useMemo(() => {
    if (!pathClickHandler?.onPathClick && !resolveCode) return { isPath: false as const };
    return detectPath(code);
  }, [code, pathClickHandler, resolveCode]);
  const previewFile = openFilePreview?.(pathDetection.purePath || code);
  const canPreviewFile = Boolean(previewFile);

  const cacheKey = requestId ? getCacheKey(requestId, cwd, code) : "";
  const [resolution, setResolution] = useState<{ key: string; type: PathType }>();
  const resolvedType = resolution?.key === cacheKey ? resolution.type : resolvedTypeCache.get(cacheKey);

  useEffect(() => {
    if (canPreviewFile || !resolveCode || !requestId || !pathDetection.isPath) return;
    const cached = resolvedTypeCache.get(cacheKey);
    if (cached !== undefined) {
      setResolution({ key: cacheKey, type: cached });
      return;
    }

    let pending = resolvingPromiseCache.get(cacheKey);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => resolveCode(requestId, code))
        .catch(() => "unknown" as const)
        .then(type => {
          resolvedTypeCache.set(cacheKey, type);
          resolvingPromiseCache.delete(cacheKey);
          return type;
        });
      resolvingPromiseCache.set(cacheKey, pending);
    }

    let subscribed = true;
    void pending.then(type => {
      if (subscribed) setResolution({ key: cacheKey, type });
    });
    return () => { subscribed = false; };
  }, [canPreviewFile, resolveCode, requestId, code, pathDetection.isPath, cacheKey]);

  // Heuristic highlight when no async resolver is provided but path handler exists
  const heuristicType = pathDetection.isPath ? pathDetection.type : undefined;

  const shouldHighlight = useMemo(() => {
    if (canPreviewFile) return true;
    if (resolveCode && requestId) {
      return (
        resolvedType === "file" ||
        resolvedType === "directory" ||
        resolvedType === "symbol"
      );
    }
    if (pathClickHandler?.onPathClick && heuristicType && heuristicType !== "unknown") {
      return true;
    }
    return false;
  }, [canPreviewFile, resolveCode, requestId, resolvedType, pathClickHandler, heuristicType]);

  const finalType: PathType | undefined = useMemo(() => {
    if (canPreviewFile) return "file";
    if (resolveCode && requestId && resolvedType && resolvedType !== "unknown") {
      return resolvedType;
    }
    if (heuristicType && heuristicType !== "unknown") return heuristicType;
    return undefined;
  }, [canPreviewFile, resolveCode, requestId, resolvedType, heuristicType]);

  const handleClick = useCallback(() => {
    if (!shouldHighlight || !finalType) return;
    if (previewFile) {
      previewFile();
      return;
    }
    if (openCodeLink && requestId) {
      try {
        openCodeLink(requestId, code, finalType);
      } catch {
        /* ignore */
      }
      return;
    }
    if (pathClickHandler?.onPathClick) {
      const purePath = pathDetection.purePath || code;
      pathClickHandler.onPathClick(purePath, finalType, pathDetection.range);
    }
  }, [
    shouldHighlight,
    finalType,
    previewFile,
    openCodeLink,
    requestId,
    code,
    pathClickHandler,
    pathDetection,
  ]);

  if (shouldHighlight && finalType) {
    const titleText = previewFile ? "在右侧预览"
      : finalType === "symbol"
        ? "跳转到符号"
        : finalType === "file"
          ? "打开文件"
          : "打开目录";
    const iconNode = renderPathIcon?.({
      code,
      purePath: pathDetection.purePath || code,
      type: finalType,
    });
    return (
      <code
        className={[className, "md-inline-code", "md-clickable-path", `md-path-type-${finalType}`]
          .filter(Boolean)
          .join(" ")}
        onClick={handleClick}
        title={titleText}
        role="link"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleClick();
          }
        }}
      >
        {iconNode ? <span className="md-clickable-path-icon">{iconNode}</span> : null}
        {showingFindHits ? children : truncatePathDisplay(code)}
      </code>
    );
  }

  return (
    <code className={["md-inline-code", className].filter(Boolean).join(" ")}>
      {children}
    </code>
  );
});
