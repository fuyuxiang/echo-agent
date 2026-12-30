import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { loadOfficePreview } from "../office-preview-loaders";

vi.mock("@office-kit/pptx", () => ({
  loadPresentation: () => ({}),
  getSlides: () => ["first", "hidden", "second"],
}));
vi.mock("@office-kit/pptx-preview", () => ({ renderSlideToSvg: (_: object, id: string) => id }));

it("keeps visible slides and rendered images in the same order without guessing missing relationships", async () => {
  const zip = new JSZip();
  const order = [3, 1, 2];
  zip.file("ppt/presentation.xml", '<presentation xmlns:r="r"><sldIdLst>' + order.map(id => '<sldId r:id="r' + id + '"/>').join('') + '</sldIdLst></presentation>');
  const rels = "ppt/_rels/presentation.xml.rels";
  zip.file(rels, '<Relationships>' + order.map(id => '<Relationship Id="r' + id + '" Target="slides/slide' + id + '.xml"/>').join('') + '</Relationships>');
  for (const id of order) zip.file('ppt/slides/slide' + id + '.xml', '<sld show="' + (id === 1 ? 'false' : '1') + '"><p><t>' + id + '</t></p><sp><nvSpPr><cNvPr hidden="1"/></nvSpPr><p><t>PRIVATE</t></p></sp></sld>');
  const load = async () => loadOfficePreview("deck.pptx", await zip.generateAsync({ type: "base64" }), new AbortController().signal);
  const preview = await load();
  if (preview.kind !== 'pptx') throw new Error("expected slides");
  expect(preview.pages.map(page => page.text)).toEqual(["3", "2"]);
  expect(await preview.pageVisual(1)).toMatchObject({ svg: 'second' });
  preview.dispose();
  zip.remove(rels);
  await expect(load()).rejects.toThrow(/关系/);
});
