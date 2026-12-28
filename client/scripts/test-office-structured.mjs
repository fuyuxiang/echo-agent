import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { createStructuredWorkbook, createStructuredPresentation } from "./office-structured.mjs";

const directory = await mkdtemp(join(tmpdir(), "echo-structured-office-test-"));
const root = resolve(import.meta.dirname, "..");
const stagedNode = join(root, "src-tauri/resources/office/node", process.platform === "win32" ? "node.exe" : "bin/node");
function runWorker(request, output) {
  return spawnSync(stagedNode,
    [join(root, "src-tauri/resources/office/worker.mjs"), output,
      join(root, "src-tauri/resources/office/fonts/NotoSansCJKsc-Regular.otf")],
    { input: JSON.stringify(request), encoding: "utf8", timeout: 30000 });
}
function createViaWorker(request, output) {
  const result = runWorker(request, output);
  assert.equal(result.status, 0, result.stderr || String(result.error));
}
try {
  const regionalSummary = join(directory, "regional-summary.xlsx");
  for (const [region, amount, appended, expected] of [
    ["华东", 600, null, [1800, 400, 2, 3]],
    ["华南", 600, null, [1200, 1000, 1, 3]],
    ["华南", 800, ["华东", 200, "有效"], [1400, 1200, 2, 4]],
  ]) {
    createViaWorker({ title: "按地区归类", format: "xlsx", workbook: { sheets: [
      { name: "明细", rows: [["地区", "金额", "状态"], ["华东", 1200, "有效"],
        [region, amount, "有效"], ["华南", 400, "有效"], ["华东", 999, "取消"], ...(appended ? [appended] : [])] },
      { name: "汇总", rows: [["地区", "金额", "笔数"], ["华东", { formula: 'SUMIFS(明细!B2:B20,明细!A2:A20,A2,明细!C2:C20,"有效")' },
        { formula: 'COUNTIFS(明细!A2:A20,A2,明细!C2:C20,"有效")' }],
      ["华南", { formula: 'SUMIF(明细!A2:A20,A3,明细!B2:B20)' }, { formula: 'COUNTIF(明细!C2:C20,"有*")' }]] },
    ] } }, regionalSummary);
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(regionalSummary);
    const sheet = book.getWorksheet("汇总");
    assert.deepEqual(["B2", "B3", "C2", "C3"].map(address => sheet.getCell(address).result), expected);
    assert.ok(sheet.getCell("B2").formula.startsWith("SUMIFS("));
  }
  const criteria = join(directory, "criteria-semantics.xlsx");
  createViaWorker({ title: "条件公式兼容性", format: "xlsx", workbook: { sheets: [
    { name: "明细", rows: [[0, 10], [1, 20], [0, 30]] },
    { name: "汇总", rows: [[{ formula: "COUNTIFS(明细!A1:A3,D1)" },
      { formula: "SUMIF(明细!A1:A3,0,明细!B1)" }, { formula: "SUMIF(明细!A1:A3,0,明细!B1:D3)" }]] },
  ] } }, criteria);
  const criteriaBook = new ExcelJS.Workbook();
  await criteriaBook.xlsx.readFile(criteria);
  assert.deepEqual(["A1", "B1", "C1"].map(address => criteriaBook.getWorksheet("汇总").getCell(address).result), [2, 40, 40]);
  const xlsx = join(directory, "monthly.xlsx");
  const income = [100, 120, 140, 160, 180, 102], cost = [60, 72, 84, 96, 108, 60];
  const rows = [
    ["月份", "收入", "成本", "利润", "利润率", "编号"],
    ...income.map((value, i) => [String(i + 1) + "月", value, cost[i],
      { formula: "B" + (i + 2) + "-C" + (i + 2), format: "#,##0.00" },
      { formula: "IF(B" + (i + 2) + "=0,0,D" + (i + 2) + "/B" + (i + 2) + ")", format: "0.00%" },
      { type: "text", value: "001234" }]),
    ["总计", { formula: "SUM(B2:B7)" }, { formula: "SUM(C2:C7)" }, { formula: "SUM(D2:D7)" }, { formula: "D8/B8" }],
  ];
  createViaWorker({ title: "月度经营分析", format: "xlsx", workbook: { sheets: [
    { name: "月度指标", rows, formats: ["General", "0.00", "0.00", "0.000", "0.000"], charts: [{ type: "bar", title: "收入与成本", categories: "A2:A7",
      series: [{ name: "收入", values: "B2:B7" }, { name: "成本", values: "C2:C7" }] }] },
    { name: "边界 校验", rows: [["项目", "结果"], ["零收入", { formula: "IFERROR(0/0,0)" }],
      ["跨表", { formula: "'月度指标'!D8" }], ["空格表名", { formula: "'边界 校验'!B2+1" }],
      ["文本公式", "=SUM(B2)"], ["日期", { type: "date", value: "2026-10-23" }],
      ["空白计数", { formula: "COUNT(C10:C12)" }], ["混合参数", { formula: 'SUM(TRUE,"3",C10:C12)' }],
      ["空白均值", { formula: "IFERROR(AVERAGE(C10:C12),0)" }],
      ["文本计数", { formula: 'COUNT(TRUE,"3","文字",A1:A2)' }],
      ["指数结合顺序", { formula: "2^3^2" }], ["日期序号", { formula: "SUM(B6)" }],
      ["早期日期", { type: "date", value: "1900-01-01" }], ["早期日期序号", { formula: "SUM(B13)" }]] },
  ] } }, xlsx);
  const book = new ExcelJS.Workbook(); await book.xlsx.readFile(xlsx);
  assert.equal(book.getWorksheet(1).getCell("B8").result, 802);
  assert.equal(book.getWorksheet(1).getCell("C8").result, 480);
  assert.equal(book.getWorksheet(1).getCell("D8").result, 322);
  assert.equal(book.getWorksheet(1).getCell("F2").value, "001234");
  assert.equal(book.getWorksheet(1).getCell("E2").numFmt, "0.00%");
  assert.equal(book.getWorksheet(1).getCell("D2").numFmt, "#,##0.00");
  assert.equal(book.getWorksheet(1).getCell("D8").numFmt, "0.000");
  assert.equal(book.getWorksheet(2).getCell("B2").result, 0);
  assert.equal(book.getWorksheet(2).getCell("B3").result, 322);
  assert.equal(book.getWorksheet(2).getCell("B4").result, 1);
  assert.equal(book.getWorksheet(2).getCell("B5").value, "=SUM(B2)");
  assert.equal(book.getWorksheet(2).getCell("B7").result, 0);
  assert.equal(book.getWorksheet(2).getCell("B8").result, 4);
  assert.equal(book.getWorksheet(2).getCell("B9").result, 0);
  assert.equal(book.getWorksheet(2).getCell("B10").result, 2);
  assert.equal(book.getWorksheet(2).getCell("B11").result, 64);
  assert.equal(book.getWorksheet(2).getCell("B12").result, 46318);
  assert.equal(book.getWorksheet(2).getCell("B14").result, 1);
  const archive = await JSZip.loadAsync(await readFile(xlsx));
  const chart = await archive.file("xl/charts/chart1.xml").async("string");
  assert.match(chart, /barChart/); assert.match(chart, /收入/); assert.match(chart, /月度指标.*B2:B7/);
  assert.match(await archive.file("xl/worksheets/sheet1.xml").async("string"), /drawing r:id="echoDrawing"/);
  assert.match(await archive.file("xl/drawings/_rels/drawingEcho1.xml.rels").async("string"), /charts\/chart1.xml/);
  assert.match(await archive.file("[Content_Types].xml").async("string"), /drawingml.chart\+xml/);

  const chartOutput = join(directory, "chart-text.xlsx");
  const chartWorkbook = {
    sheets: [{ name: "图表数据", rows: [["类别", "数量"], ["第一季 & \"重点\"", 123]],
      charts: [{ type: "bar", title: "增长 <年度>", categories: "A2:A2", series: [{ name: "销售额 🚀", values: "B2:B2" }] }] }],
  };
  for (const [field, update] of [
    ["分类单元格 A2", sheet => { sheet.rows[1][0] = "Q1\u0000data"; }],
    ["第 1 个系列名称", sheet => { sheet.charts[0].series[0].name = "收入\u000b"; }],
    ["图表标题", sheet => { sheet.charts[0].title = "标题\ud800"; }],
  ]) {
    const invalid = structuredClone(chartWorkbook);
    update(invalid.sheets[0]);
    await assert.rejects(createStructuredWorkbook(invalid, chartOutput), new RegExp(field));
    assert.equal(existsSync(chartOutput), false, "invalid chart must not leave an output file");
  }
  await createStructuredWorkbook(chartWorkbook, chartOutput);
  const validChart = await JSZip.loadAsync(await readFile(chartOutput));
  const validChartXml = await validChart.file("xl/charts/chart1.xml").async("string");
  assert.match(validChartXml, /第一季 &amp; &quot;重点&quot;/);
  assert.match(validChartXml, /增长 &lt;年度&gt;/);
  assert.match(validChartXml, /销售额 🚀/);

  const roundedPath = join(directory, "rounding.xlsx");
  const roundingCases = [
    ["ROUND(10.075,2)", 10.08], ["ROUND(-10.075,2)", -10.08],
    ["ROUND(1.005,2)", 1.01], ["ROUND(-1.005,2)", -1.01],
    ["ROUND(1.275,2)", 1.28], ["ROUND(2.5,0)", 3], ["ROUND(-2.5,0)", -3],
    ["ROUND(1250,-2)", 1300], ["ROUND(-1250,-2)", -1300],
    ["ROUND(1.5E-12,12)", 2e-12], ["ROUND(1E-20,12)", 0],
    ["ROUND(1E20,-12)", 1e20], ["ROUND(10.07,2)", 10.07],
    ["ROUND(123456789012345.5,0)", 123456789012346],
    ["ABS(-48)", 48], ["MEDIAN(1,3,8,4)", 3.5], ["PRODUCT(3,7,2)", 42],
    ["ROUND(1.005-0.0000000000000001,2)", 1.01],
  ];
  createViaWorker({ title: "舍入边界", format: "xlsx", workbook: { sheets: [{
    name: "舍入", rows: [["公式", "结果", "依赖结果"], ...roundingCases.map(([formula], i) =>
      [formula, { formula }, { formula: "B" + (i + 2) + "*100" }])],
    charts: [{ type: "bar", categories: "A2:A3", series: [{ name: "舍入结果", values: "B2:B3" }] }],
  }] } }, roundedPath);
  const rounded = new ExcelJS.Workbook(); await rounded.xlsx.readFile(roundedPath);
  roundingCases.forEach(([formula, expected], i) => {
    assert.equal(rounded.getWorksheet(1).getCell(i + 2, 2).result, expected, formula);
    assert.equal(rounded.getWorksheet(1).getCell(i + 2, 3).result, expected * 100, formula + " dependency");
  });
  const roundingArchive = await JSZip.loadAsync(await readFile(roundedPath));
  const roundingChart = await roundingArchive.file("xl/charts/chart1.xml").async("string");
  assert.match(roundingChart, /<c:v>10\.08<\/c:v>/);
  assert.match(roundingChart, /<c:v>-10\.08<\/c:v>/);

  const pptx = join(directory, "briefing.pptx");
  createViaWorker({ title: "六页汇报", format: "pptx", slides: [
    { title: "季度经营汇报", body: "收入 802，成本 480，利润 322。" },
    { title: "关键结论", layout: "columns", columns: [
      { title: "来源", body: "所有指标来自同一份已核对的数据。" },
      { title: "口径", body: "金额以万元计。" },
    ] },
    { title: "气温趋势", chart: { type: "line", categories: ["1月", "2月", "3月"], series: [{ name: "气温", values: ["-5", "6.5", 14] }] } },
    { title: "收入与成本", chart: { type: "bar", categories: ["1月", "2月"], series: [{ name: "收入", values: [100, 120] }, { name: "成本", values: [60, 72] }] } },
    { title: "气温记录", table: [["月份", "气温"], ["一月", -5], ["二月", "6.5℃"], ["三月", 14]] },
    { title: "下一步", body: "按已确认的口径开展后续复核。" },
  ] }, pptx);
  const deck = await JSZip.loadAsync(await readFile(pptx));
  const slideNames = Object.keys(deck.files).filter(p => /^ppt\/slides\/slide\d+\.xml$/.test(p));
  assert.equal(slideNames.length, 6);
  const coverXml = await deck.file("ppt/slides/slide1.xml").async("string");
  assert.match(coverXml, /<a:t>季度经营汇报<\/a:t>/);
  assert.match(coverXml, /name="Title"/);
  const columnsXml = await deck.file("ppt/slides/slide2.xml").async("string");
  assert.equal(columnsXml.match(/name="Column text"/g).length, 2);
  assert.equal(Object.keys(deck.files).filter(p => /^ppt\/charts\/chart\d+\.xml$/.test(p)).length, 2);
  const chartXml = await deck.file("ppt/charts/chart1.xml").async("string");
  assert.match(chartXml, /<c:v>-5<\/c:v>/);
  assert.match(chartXml, /<c:v>6\.5<\/c:v>/);
  const tableXml = await deck.file("ppt/slides/slide5.xml").async("string");
  assert.match(tableXml, /<a:tbl>/);
  assert.match(tableXml, /<a:t>-5<\/a:t>/);
  assert.match(tableXml, /<a:t>6\.5℃<\/a:t>/);

  const componentPptx = join(directory, "component-briefing.pptx");
  createViaWorker({ title: "试点项目复盘", format: "pptx", slides: [
    { title: "试点项目复盘", template: "business", layout: "cover", notes: "说明试点范围和本次的讨论目标。" },
    { title: "记录试点里程碑", layout: "timeline", steps: [{ title: "四月启动" }, { title: "六月复盘", body: "汇总试用反馈。" }] },
    { title: "验证与复查", steps: [{ title: "验证样本" }, { title: "复查问题" }] },
    { title: "试点覆盖范围", metrics: [{ title: "参与团队", value: "6 个" }, { title: "观察周期", value: "3 个月" }] },
    { title: "月度试用团队数", chart: { type: "bar", categories: ["四月", "五月", "六月"], series: [{ name: "团队数", values: [2, 4, 6] }] },
      insights: [{ title: "覆盖范围扩大", body: "六月达到四月的三倍。" }] },
    { title: "待确认事项", table: [["任务", "状态"], ["访谈", "待开始"]], insights: [{ title: "补齐反馈", body: "安排访谈。" }] },
  ] }, componentPptx);
  const componentDeck = await JSZip.loadAsync(await readFile(componentPptx));
  const slideXml = page => componentDeck.file(`ppt/slides/slide${page}.xml`).async("string");
  assert.match(await slideXml(1), /<a:srgbClr val="132B42"/);
  assert.match(await componentDeck.file("ppt/slides/_rels/slide1.xml.rels").async("string"), /Target="\.\.\/slideLayouts\/slideLayout2\.xml"/);
  assert.match(await componentDeck.file("ppt/slideLayouts/slideLayout2.xml").async("string"), /<p:cSld name="封面">/);
  assert.match(await componentDeck.file("ppt/notesSlides/notesSlide1.xml").async("string"), /说明试点范围和本次的讨论目标/);
  assert.match(await slideXml(2), /<a:prstGeom prst="ellipse"/);
  assert.match(await slideXml(3), /name="Process arrow"/);
  assert.match(await slideXml(4), /<a:t>6 个<\/a:t>/);
  assert.match(await slideXml(5), /<p:graphicFrame>/);
  assert.match(await slideXml(5), /<a:t>覆盖范围扩大<\/a:t>/);
  assert.match(await slideXml(6), /<a:tbl>/);
  assert.match(await slideXml(6), /<a:t>补齐反馈<\/a:t>/);
  assert.ok(componentDeck.file(/^ppt\/embeddings\/.*\.xlsx$/).length > 0, "native chart can edit its embedded data");
  for (const relationship of componentDeck.file(/\.rels$/)) {
    assert.doesNotMatch(await relationship.async("string"), /TargetMode="External"/);
  }
  for (const [template, color] of [["academic", "FBF9FC"], ["editorial", "19352C"]]) {
    const path = join(directory, template + ".pptx");
    createViaWorker({ title: "模板核验", format: "pptx", slides: [{ title: "模板核验", template }] }, path);
    const themedDeck = await JSZip.loadAsync(await readFile(path));
    assert.match(await themedDeck.file("ppt/slides/slide1.xml").async("string"), new RegExp(`<a:srgbClr val="${color}"`));
  }

  const illustrated = join(directory, "illustrated.pptx");
  const image = "src-tauri/icons/128x128.png";
  createViaWorker({
    title: "图文手册",
    format: "pptx",
    slides: [
      { title: "图文手册", subtitle: "示例副标题", image },
      { title: "活动场景", layout: "image-text", body: "图片旁边的文字可编辑。", image, imagePosition: "left" },
      { title: "课程总结", layout: "quote", body: "在实践中复习。" },
    ],
    slideImages: Object.fromEntries([0, 1].map(index => [
      index, { path: join(root, image), mime: "png", width: 128, height: 128 },
    ])),
  }, illustrated);
  const illustratedDeck = await JSZip.loadAsync(await readFile(illustrated));
  for (const page of [1, 2]) {
    const xml = await illustratedDeck.file(`ppt/slides/slide${page}.xml`).async("string");
    const relationships = await illustratedDeck.file(`ppt/slides/_rels/slide${page}.xml.rels`).async("string");
    assert.match(xml, /<p:pic>/);
    assert.match(xml, /<a:blip r:embed=/);
    assert.match(xml, /<p:txBody>/);
    assert.doesNotMatch(relationships, /TargetMode="External"/);
  }
  const unapprovedImage = runWorker({
    title: "图文手册",
    format: "pptx",
    slides: [{ title: "封面", image: "https://example.invalid/cover.png" }],
  }, join(directory, "unapproved-image.pptx"));
  assert.equal(unapprovedImage.status, 1);
  assert.match(unapprovedImage.stderr, /图片必须来自当前工作区或本轮附件/);

  const invalidPptx = join(directory, "invalid.pptx");
  for (const [slides, error] of [
    [[{ title: "封面", template: "toString" }], /模板无效/],
    [[{ title: "封面" }, { title: "第二页", template: "academic" }], /只能在第一页/],
    [[{ title: "流程", layout: "process", steps: [{ title: "验证样本" }] }], /步骤需要 2–5 项/],
    [[{ title: "解读", insights: [{ title: "结论", body: "说明" }] }], /需要搭配表格或图表/],
  ]) {
    const result = runWorker({ title: "版式错误", format: "pptx", slides }, invalidPptx);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    await assert.rejects(access(invalidPptx));
  }
  for (const value of ["", "6℃", "0x10", "1e999", null, false]) {
    const result = runWorker({ title: "汇报", format: "pptx", slides: [
      { title: "封面" },
      { title: "图表", chart: { type: "line", categories: ["1月"], series: [{ name: "气温", values: [value] }] } },
    ] }, invalidPptx);
    assert.equal(result.status, 1);
    assert.match(result.stderr.trim(), /^第 2 页图表第 1 个系列第 1 个值需要有限数字[^\n]*$/);
    await assert.rejects(access(invalidPptx));
  }
  await assert.rejects(createStructuredPresentation("标题", [{ title: "表格", table: [["一", "二"], [1]] }], invalidPptx), /第 1 页表格第 2 行需要 2 列/);

  for (const [name, spec, expected] of [
    ["cycle", { sheets: [{ name: "表", rows: [[{ formula: "A1" }]] }] }, /循环引用/],
    ["external", { sheets: [{ name: "表", rows: [[{ formula: "'[secret.xlsx]表'!A1" }]] }] }, /外部/],
    ["unused-external", { sheets: [{ name: "表", rows: [[{ formula: "IF(TRUE,1,'[secret.xlsx]表'!A1)" }]] }] }, /外部/],
    ["unsupported", { sheets: [{ name: "表", rows: [[{ formula: 'IFERROR(HYPERLINK("https://example.invalid"),0)' }]] }] }, /不支持/],
    ["unused-unsupported", { sheets: [{ name: "表", rows: [[{ formula: 'IF(TRUE,1,HYPERLINK("https://example.invalid"))' }]] }] }, /不支持/],
    ["division", { sheets: [{ name: "表", rows: [[{ formula: "1/0" }]] }] }, /除数为零/],
    ["date", { sheets: [{ name: "表", rows: [[{ type: "date", value: "2026-02-30" }]] }] }, /日期无效/],
    ["duplicate", { sheets: [{ name: "Sheet", rows: [[1]] }, { name: "sheet", rows: [[2]] }] }, /名称/],
    ["chart-length", { sheets: [{ name: "表", rows: [["分类", "数值"], ["甲", 1], ["乙", 2]], charts: [
      { type: "line", categories: "A2:A3", series: [{ name: "数值", values: "B2" }] },
    ] }] }, /长度不一致/],
  ]) {
    const output = join(directory, name + ".xlsx");
    await assert.rejects(createStructuredWorkbook(spec, output), expected);
    await assert.rejects(access(output), undefined, "invalid content must not publish a file");
  }
  await assert.rejects(createStructuredPresentation("标题", [{ title: "过密", body: "字".repeat(701) }], join(directory, "overflow.pptx")), /过多/);
  await assert.rejects(createStructuredPresentation("标题", [{ title: "过密表格", table: Array.from({ length: 12 }, () => Array(8).fill("很长的内容".repeat(15))) }], join(directory, "overflow-table.pptx")), /过多/);
  console.log("Structured Office passed: formulas, slide templates, editable components, native charts and tables, notes, local images and invalid-input rejection.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
