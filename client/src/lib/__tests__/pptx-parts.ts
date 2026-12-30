/** Minimal package parts with real relationships for ZIP reader tests. */
export function pptxParts(...titles: string[]) {
  const order = titles.map((_, i) => i + 1);
  return [
    { name: "ppt/presentation.xml", xml: '<presentation xmlns:r="r"><sldIdLst>' +
      order.map(n => '<sldId r:id="s' + n + '"/>').join("") + '</sldIdLst></presentation>' },
    { name: "ppt/_rels/presentation.xml.rels", xml: '<Relationships>' +
      order.map(n => '<Relationship Id="s' + n + '" Target="slides/slide' + n + '.xml"/>').join("") + '</Relationships>' },
    ...titles.map((title, i) => ({ name: "ppt/slides/slide" + (i+1) + ".xml", xml: "<sld><p><t>" + title + "</t></p></sld>" })),
  ];
}
