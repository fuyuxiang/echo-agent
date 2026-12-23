import { describe, expect, it, vi } from 'vitest';
import ssf from 'ssf';
import JSZip from 'jszip';
import { cellAddress, columnLabel, floorDevicePixels, officeArchive, officeBytes, officeKind, pdfRenderSize, searchExcerpt, spreadsheetNumberFormat } from '../office-preview';
import { loadOfficePreview } from '../office-preview-loaders';

const getDocument = vi.hoisted(() => vi.fn());
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ getDocument, GlobalWorkerOptions: {}, version: 'test' }));

describe('PDF preview dimensions', () => {
  it('corrects floating-point noise without rounding real fractions up during auto-fit', () => {
    expect(floorDevicePixels(339.99999999999994)).toBe(340);
    expect(floorDevicePixels(339.999999)).toBe(339);
    expect(floorDevicePixels(340.75)).toBe(340);
  });

  it.each([
    [595.28, 841.89, 340.00000000000006, 340, 481], // A4 at 125% display scaling
    [612, 792, 675.0000000000001, 675, 874], // Letter at 150%
    [792, 612, 675, 675, 522], // rotated Letter
    [595.28, 841.89, 476.224, 477, 674], // manual 80% zoom
  ])('rounds only the final canvas for %d × %d at %d pixels', (width, height, requested, x, y) => {
    expect(pdfRenderSize({ width, height }, requested)).toEqual({ width: x, height: y, scale: requested / width });
  });

  it('uses both PDF.js scale limits for canvas sizing', () => {
    expect(pdfRenderSize({ width: 10005, height: 7250 }, 116)).toEqual({ width: 1001, height: 725, scale: 0.1 });
    expect(pdfRenderSize({ width: 595, height: 842 }, 2975)).toEqual({ width: 1785, height: 2526, scale: 3 });
  });

  it('keeps thumbnail resolution independent of the minimum reading zoom', () => {
    const base = { width: 40000, height: 40000 };
    expect(pdfRenderSize(base, 116, 'thumbnail')).toMatchObject({ width: 116, height: 116 });
    expect(pdfRenderSize(base, 232, 'thumbnail')).toMatchObject({ width: 232, height: 232 });
    expect(pdfRenderSize(base, 116)).toMatchObject({ width: 4000, height: 4000 });
  });

  it('rejects dimensions that overflow at rendering scale before handing pages to the view', async () => {
    const destroy = vi.fn();
    getDocument.mockReturnValueOnce({
      promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 1, height: 1e308 }) }) }),
      destroy,
    });
    await expect(loadOfficePreview('bad.pdf', btoa('%PDF'), new AbortController().signal)).rejects.toThrow(/尺寸无效/);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each([NaN, Infinity, -Infinity, 0, -1])('rejects invalid PDF dimensions (%s)', value => {
    expect(() => pdfRenderSize({ width: value, height: 100 }, 100)).toThrow(/尺寸无效/);
    expect(() => pdfRenderSize({ width: 100, height: value }, 100)).toThrow(/尺寸无效/);
    expect(() => pdfRenderSize({ width: 100, height: 100 }, value)).toThrow(/尺寸无效/);
  });

  it('checks the rounded pixel budget before resizing a canvas or starting a render', async () => {
    const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
    const pages = [[620, 6765], [4095.99, 4096.001], [16384.001, 100], [100, 16384.001]].map(([width, height]) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: width * scale, height: height * scale }),
      render,
    }));
    getDocument.mockReturnValueOnce({
      promise: Promise.resolve({ numPages: pages.length, getPage: async (n: number) => pages[n - 1] }),
      destroy: vi.fn(),
    });
    const { signal } = new AbortController();
    const model = await loadOfficePreview('test.pdf', btoa('%PDF'), signal);
    const canvas = { width: 0, height: 0, getContext: vi.fn(() => ({})) } as unknown as HTMLCanvasElement;
    try {
      // 1240 × 13530 is 16 pixels below the budget. A spurious row would exceed it.
      await model.renderPdf!(0, canvas, 1240, signal);
      expect([canvas.width, canvas.height]).toEqual([1240, 13530]);
      for (const i of [1, 2, 3]) {
        await expect(model.renderPdf!(i, canvas, model.pages[i].width, signal)).rejects.toThrow(/页面尺寸过大/);
      }
      await expect(model.renderPdf!(0, canvas, NaN, signal)).rejects.toThrow(/尺寸无效/);
      expect([canvas.width, canvas.height]).toEqual([1240, 13530]);
      expect(canvas.getContext).toHaveBeenCalledTimes(1);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      model.dispose();
    }
  });
});

describe('office preview input and original number formats', () => {
  it('renders currency, percentage, date and literal values using Excel formats', () => {
    for (const [format, value, expected] of [
      ['¥#,##0.00', 120500.5, '¥120,500.50'],
      ['"¥"#,##0.00', 120500.5, '¥120,500.50'],
      ['[$¥-804]#,##0.00', 120500.5, '¥120,500.50'],
      ['\\¥#,##0.00', 120500.5, '¥120,500.50'],
      ['0.0%', 0.402, '40.2%'],
      ['yyyy-mm-dd', 46082, '2026-03-01'],
    ] as const) expect(ssf.format(spreadsheetNumberFormat(format), value)).toBe(expected);
  });
  it('navigates actual spreadsheet coordinates including sparse far rows', () => {
    expect(cellAddress('XFD1048576')).toEqual({ row: 1048576, column: 16384 });
    expect(columnLabel(16384)).toBe('XFD');
    for (const invalid of ['A0', 'XFE1', 'A1048577', '1A', '../A1']) expect(cellAddress(invalid)).toBeNull();
    expect(cellAddress('$ab$5000')).toEqual({ row: 5000, column: 28 });
  });
  it('reads bounded binary payloads and rejects oversized input before decoding', () => {
    expect([...officeBytes('data:application/pdf;base64,JVBERg==')]).toEqual([37, 80, 68, 70]);
    expect(() => officeBytes(btoa('a'.repeat(200)), 5)).toThrow(/限制/);
    expect(() => officeBytes('')).toThrow(/为空/);
  });
  it('passes only fully admitted Office archives to rendering libraries', async () => {
    const zip = new JSZip(); zip.file('word/document.xml', '<document>safe content</document>');
    expect(new TextDecoder().decode(officeArchive(await zip.generateAsync({ type: 'uint8array' }))['word/document.xml'])).toContain('safe content');
    zip.file('word/oversized.xml', 'a'.repeat(4 * 1024 * 1024 + 1));
    expect(() => officeArchive(new Uint8Array(0))).toThrow();
    const oversized = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    expect(() => officeArchive(oversized)).toThrow(/limit/);
  });
  it('identifies the four workbench formats and searches without interpreting markup', () => {
    expect(['deck.pptx','report.docx','data.xlsx','paper.pdf'].map(officeKind)).toEqual(['pptx','docx','sheet','pdf']);
    expect(officeKind('notes.txt')).toBeNull();
    expect(searchExcerpt('Spring <script> text', 'spring')).toContain('<script>');
    expect(searchExcerpt('春天的记录', '秋天')).toBe('');
  });
});
