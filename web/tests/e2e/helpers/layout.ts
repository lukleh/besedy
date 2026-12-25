/**
 * What is wrong with a rendered page whatever its design: things cut off,
 * covered, spilling out of their box, missing or untranslated.
 */
import type { Page } from "@playwright/test";
import messages from "../../../messages/en.json";

/** Every such problem on the open page, as readable lines. */
export function findLayoutProblems(page: Page): Promise<string[]> {
  return page.evaluate(async ({ namespaces, screenWidth }) => {
    const CONTROLS =
      "a[href], button, input, select, textarea, summary, [role=button], [role=tab], [role=switch], [role=checkbox], [role=combobox], [role=slider]";
    const problems = new Set<string>();
    const pageWidth = screenWidth;

    const describe = (element: Element) => {
      const id = element.getAttribute("data-testid") ?? element.getAttribute("data-slot");
      const label = (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
      return `<${element.tagName.toLowerCase()}${id ? ` ${id}` : ""}> "${label.replace(/\s+/g, " ").slice(0, 60)}"`;
    };
    const ancestors = function* (element: Element) {
      for (let next: Element | null = element; next; next = next.parentElement) yield next;
    };
    const isShown = (element: Element) =>
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      // Text for screen readers only sits in a box of one pixel.
      [...ancestors(element)].every((box) => {
        const { width, height } = box.getBoundingClientRect();
        return getComputedStyle(box).display === "contents" || width > 1 || height > 1;
      });

    /** How far a part of `element` is cut off for good: not by a box that scrolls. */
    const cutOff = (part: DOMRect, element: Element): string | null => {
      for (const box of ancestors(element)) {
        const style = getComputedStyle(box);
        if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") return null;
        if (box === document.body || box === document.documentElement) break;
        const edge = box.getBoundingClientRect();
        const gone = (scrolls: string, before: number, after: number, size: number) => {
          if (scrolls !== "hidden" && scrolls !== "clip") return 0;
          const lost = Math.max(before, after);
          // Wholly outside is hidden on purpose, such as a closed panel.
          return lost >= size ? 0 : lost;
        };
        const lost = Math.max(
          gone(style.overflowX, edge.left - part.left, part.right - edge.right, part.width),
          gone(style.overflowY, edge.top - part.top, part.bottom - edge.bottom, part.height)
        );
        if (lost > 2) return `${Math.round(lost)}px by ${describe(box).split(" \"")[0]}`;
        if (/auto|scroll/.test(style.overflowX + style.overflowY)) return null;
        if (style.position === "fixed") break;
      }
      // Wholly past the left edge is a closed side panel; past the right edge, a
      // row that did not fit.
      const lost = Math.max(part.right > 0 ? -part.left : 0, part.right - pageWidth);
      return lost > 1 ? `${Math.round(lost)}px by the edge of the screen` : null;
    };

    const { scrollWidth } = document.documentElement;
    if (scrollWidth > pageWidth + 1) {
      const widest = [...document.body.querySelectorAll("*")]
        .filter((element) => element.getBoundingClientRect().right > pageWidth + 1)
        .slice(0, 3);
      problems.add(`the page scrolls sideways: ${scrollWidth} of ${pageWidth}px, ${widest.map(describe).join(", ")}`);
    }

    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const rawKey = new RegExp(`^(${namespaces.join("|")})(\\.\\w+)+$`);
    const badText = (text: string) =>
      rawKey.test(text) || /\bundefined\b|\bNaN\b|Invalid Date|\[object /.test(text);
    while (texts.nextNode()) {
      const text = texts.currentNode.textContent!.trim();
      const element = texts.currentNode.parentElement!;
      if (!text || element.closest("script, style, noscript, textarea, option") || !isShown(element)) continue;
      if (badText(text)) problems.add(`not a text for people: "${text.slice(0, 80)}"`);

      const range = document.createRange();
      range.selectNodeContents(texts.currentNode);
      for (const line of range.getClientRects()) {
        const lost = cutOff(line, element);
        if (lost) problems.add(`text cut off ${lost}: ${describe(element)}`);
        // The nearest box one can see: a button, badge or card.
        for (const box of ancestors(element)) {
          const style = getComputedStyle(box);
          if (style.overflowX !== "visible") break;
          const drawn =
            parseFloat(style.borderLeftWidth) > 0 || !/^rgba\(0, 0, 0, 0\)$|^transparent$/.test(style.backgroundColor);
          if (!drawn || style.display === "inline") continue;
          const edge = box.getBoundingClientRect();
          const spill = Math.max(edge.left - line.left, line.right - edge.right);
          if (spill > 1) problems.add(`text spills ${Math.round(spill)}px out of ${describe(box)}`);
          break;
        }
      }
    }

    for (const element of document.querySelectorAll("[aria-label], [title], [placeholder], [alt]")) {
      for (const name of ["aria-label", "title", "placeholder", "alt"]) {
        const text = element.getAttribute(name);
        if (text && badText(text)) problems.add(`not a text for people, in ${name}: "${text.slice(0, 80)}"`);
      }
    }

    const controls = [...document.querySelectorAll<HTMLElement>(CONTROLS)].filter(
      (control) =>
        !control.closest("[aria-hidden=true], [inert]") &&
        !control.matches(":disabled, [aria-disabled=true]") &&
        isShown(control)
    );
    // Before anything is scrolled: scrollIntoView also moves boxes that a person
    // cannot scroll, which would bring what they cut off back into view.
    for (const control of controls) {
      const rect = control.getClientRects()[0];
      const lost = rect && cutOff(rect, control);
      if (lost) problems.add(`control cut off ${lost}: ${describe(control)}`);
    }
    for (const control of controls) {
      control.scrollIntoView({ block: "center", behavior: "instant" });
      const rect = control.getClientRects()[0];
      if (!rect) continue;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit && !control.contains(hit) && !hit.contains(control) && !hit.closest("label")?.contains(control)) {
        problems.add(`control covered: ${describe(control)} by ${describe(hit)}`);
      }
    }

    for (const image of document.images) {
      if (!isShown(image)) continue;
      image.scrollIntoView({ block: "center", behavior: "instant" });
      await image.decode().catch(() => problems.add(`image did not load: ${image.currentSrc || image.src}`));
    }
    window.scrollTo(0, 0);
    return [...problems];
  }, { namespaces: Object.keys(messages), screenWidth: page.viewportSize()!.width });
}
