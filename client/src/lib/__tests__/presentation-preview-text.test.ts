import { describe, expect, it } from "vitest";
import { bindSlideParagraphs, readSlideText, slideSelection } from "../presentation-preview-text";

describe("slide text selection", () => {
  it("uses shape and paragraph ids to distinguish identical text, skipping bullets and preserving source offsets", () => {
    const xml = new DOMParser().parseFromString(
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
      + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:spTree>'
      + '<p:sp><p:nvSpPr><p:cNvPr id="4"/></p:nvSpPr><p:txBody><a:p/></p:txBody></p:sp>'
      + '<p:sp><p:nvSpPr><p:cNvPr id="5"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>同文</a:t></a:r></a:p></p:txBody></p:sp>'
      + '<p:sp><p:nvSpPr><p:cNvPr id="6"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>同文</a:t></a:r><a:br/><a:r><a:t>下行🌱</a:t></a:r></a:p></p:txBody></p:sp>'
      + '</p:spTree></p:sld>', "application/xml",
    );
    const body = document.implementation.createHTMLDocument("").body;
    body.innerHTML = '<div data-pptx-shape-id="6"><p data-pptx-paragraph="0">'
      + '<span style="margin-right:5px">•</span><span>同文<br>下行🌱</span></p></div>'
      + '<div data-pptx-shape-id="5"><p data-pptx-paragraph="0"><span>同文</span></p></div>'
      + '<p data-pptx-paragraph="0">同文</p>';
    const part = "ppt/slides/slide3.xml";
    const paragraphs = bindSlideParagraphs(body, readSlideText(xml, part));
    expect(paragraphs.size).toBe(2);
    const [bullet, run] = body.querySelector("p")!.children;
    const range = body.ownerDocument.createRange();
    range.setStart(run.lastChild!, 2);
    range.setEnd(run.lastChild!, 4);
    expect(slideSelection(range, paragraphs)).toEqual({ kind: "slide", part, paragraph: 2, from: 5, to: 7, text: "🌱" });
    range.selectNodeContents(bullet);
    expect(slideSelection(range, paragraphs)).toBeNull();
    range.selectNodeContents(body.querySelector("[data-pptx-shape-id='5'] span")!);
    expect(slideSelection(range, paragraphs)?.paragraph).toBe(1);
  });
});
