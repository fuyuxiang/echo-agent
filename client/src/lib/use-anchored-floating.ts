import {
  useCallback,
  useLayoutEffect,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

export type FloatingPlacement = "top" | "bottom" | "right";
export type FloatingAlignment = "start" | "center" | "end";
export type FloatingWidth = number | "anchor" | "content";

interface FloatingLayout {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: FloatingPlacement;
}

interface AnchoredFloatingOptions {
  preferredPlacement?: FloatingPlacement;
  /** Include this element when measuring the right edge for side placement. */
  rightBoundaryRef?: RefObject<HTMLElement | null>;
  /** Horizontal distance from the right edge. A negative value overlaps it. */
  rightOffset?: number;
  align?: FloatingAlignment;
  width?: FloatingWidth;
  /** Cap content-sized menus without turning the cap into a fixed width. */
  maxWidth?: number;
  estimatedHeight?: number;
  maxHeight?: number;
  offset?: number;
  viewportMargin?: number;
  zIndex?: CSSProperties["zIndex"];
}

const hiddenStyle = (zIndex: CSSProperties["zIndex"]): CSSProperties => ({
  position: "fixed",
  right: "auto",
  bottom: "auto",
  visibility: "hidden",
  pointerEvents: "none",
  zIndex,
});

/**
 * Position a body-portalled popover next to an anchor without allowing any
 * scroll container or rounded-card overflow rule to clip it.
 */
export function useAnchoredFloating(
  anchorRef: RefObject<HTMLElement | null>,
  floatingRef: RefObject<HTMLElement | null>,
  open: boolean,
  options: AnchoredFloatingOptions = {},
): { style: CSSProperties; placement: FloatingPlacement | null } {
  const {
    preferredPlacement = "top",
    rightBoundaryRef,
    align = "start",
    width = "content",
    maxWidth = Infinity,
    estimatedHeight = 240,
    maxHeight = Infinity,
    offset = 8,
    rightOffset = offset,
    viewportMargin = 8,
    zIndex = "var(--echo-layer-popover)",
  } = options;
  const [layout, setLayout] = useState<FloatingLayout | null>(null);

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    const floating = floatingRef.current;
    if (!anchor || !floating) return;

    const rect = anchor.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    // A zero-sized rect is also what non-layout environments such as JSDOM
    // return for visible controls. Only apply the off-screen guard when the
    // browser supplied a measurable anchor box.
    const hasMeasurableArea = rect.width > 0 || rect.height > 0;
    if (hasMeasurableArea && (
      rect.bottom <= 0
      || rect.top >= viewportHeight
      || rect.right <= 0
      || rect.left >= viewportWidth
    )) {
      setLayout(null);
      return;
    }

    const maxViewportWidth = Math.max(0, Math.min(maxWidth, viewportWidth - viewportMargin * 2));
    // `offsetWidth` is integer-rounded. Writing that rounded value back as a
    // border-box width can make intrinsically-sized text a fraction of a pixel
    // too narrow. CJK text then wraps its final glyph onto a second line. Keep
    // the sub-pixel measurement for positioning and let CSS continue to own
    // the intrinsic width in `content` mode.
    const contentRectWidth = floating.getBoundingClientRect().width;
    const measuredWidth = width === "anchor"
      ? rect.width
      : width === "content"
        ? contentRectWidth || floating.offsetWidth
        : width;
    const floatingWidth = Math.min(
      Math.max(0, measuredWidth || rect.width),
      maxViewportWidth,
    );
    const measuredHeight = Math.min(
      floating.scrollHeight || floating.offsetHeight || estimatedHeight,
      maxHeight,
    );
    const updateLayout = (next: FloatingLayout) => setLayout((previous) => (
      previous
      && previous.left === next.left
      && previous.top === next.top
      && previous.width === next.width
      && previous.maxHeight === next.maxHeight
      && previous.placement === next.placement
        ? previous
        : next
    ));

    if (preferredPlacement === "right") {
      const boundaryRight = rightBoundaryRef?.current?.getBoundingClientRect().right ?? rect.right;
      const left = Math.max(viewportMargin, Math.max(rect.right, boundaryRight) + rightOffset);
      const renderedHeight = Math.min(measuredHeight, viewportHeight - viewportMargin * 2);
      const desiredTop = left < rect.right ? rect.bottom + offset : rect.top;
      const top = Math.max(viewportMargin, Math.min(desiredTop, viewportHeight - renderedHeight - viewportMargin));
      const availableHeight = viewportHeight - top - viewportMargin;
      if (left + floatingWidth <= viewportWidth - viewportMargin && availableHeight > 0) {
        updateLayout({ left, top, width: floatingWidth, maxHeight: availableHeight, placement: "right" });
        return;
      }
    }

    const spaceAbove = Math.max(0, rect.top - offset - viewportMargin);
    const spaceBelow = Math.max(0, viewportHeight - rect.bottom - offset - viewportMargin);
    const preferTop = preferredPlacement === "top";
    const preferredSpace = preferTop ? spaceAbove : spaceBelow;
    const alternateSpace = preferTop ? spaceBelow : spaceAbove;
    const placement: FloatingPlacement = preferredSpace >= measuredHeight
      || preferredSpace >= alternateSpace
      ? (preferTop ? "top" : "bottom")
      : (preferTop ? "bottom" : "top");
    const availableHeight = placement === "top" ? spaceAbove : spaceBelow;
    const renderedHeight = Math.min(measuredHeight, availableHeight);

    const desiredLeft = align === "end"
      ? rect.right - floatingWidth
      : align === "center"
        ? rect.left + (rect.width - floatingWidth) / 2
        : rect.left;
    const maxLeft = Math.max(viewportMargin, viewportWidth - floatingWidth - viewportMargin);
    const left = Math.min(Math.max(viewportMargin, desiredLeft), maxLeft);
    const desiredTop = placement === "top"
      ? rect.top - offset - renderedHeight
      : rect.bottom + offset;
    const maxTop = Math.max(viewportMargin, viewportHeight - renderedHeight - viewportMargin);
    const top = Math.min(Math.max(viewportMargin, desiredTop), maxTop);

    updateLayout({ left, top, width: floatingWidth, maxHeight: availableHeight, placement });
  }, [
    align,
    anchorRef,
    estimatedHeight,
    floatingRef,
    maxHeight,
    maxWidth,
    offset,
    preferredPlacement,
    rightBoundaryRef,
    rightOffset,
    viewportMargin,
    width,
  ]);

  useLayoutEffect(() => {
    if (!open) {
      setLayout(null);
      return;
    }

    updatePosition();
    const frame = window.requestAnimationFrame(updatePosition);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(updatePosition);
    if (anchorRef.current) observer?.observe(anchorRef.current);
    if (floatingRef.current) observer?.observe(floatingRef.current);
    if (rightBoundaryRef?.current) observer?.observe(rightBoundaryRef.current);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [anchorRef, floatingRef, open, rightBoundaryRef, updatePosition]);

  return {
    placement: layout?.placement ?? null,
    style: layout
      ? {
          position: "fixed",
          right: "auto",
          bottom: "auto",
          left: layout.left,
          top: layout.top,
          // Do not lock content-sized surfaces to a measured width. Apart
          // from avoiding fractional-pixel wrapping, this lets menus and
          // tooltips respond when their text or font metrics change.
          width: width === "content" ? undefined : layout.width,
          maxWidth: Number.isFinite(maxWidth)
            ? `min(${maxWidth}px, calc(100vw - ${viewportMargin * 2}px))`
            : `calc(100vw - ${viewportMargin * 2}px)`,
          maxHeight: Math.min(layout.maxHeight, maxHeight),
          overflowY: "auto",
          overscrollBehavior: "contain",
          zIndex,
        }
      : hiddenStyle(zIndex),
  };
}
