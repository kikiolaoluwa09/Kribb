import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';
import type { Kobo } from '../../contracts/index.js';
import { displayNaira } from '../money/index.js';
import { displayLagos } from '../time/index.js';

const require = createRequire(import.meta.url);
// The built-in PDF fonts have no ₦ sign.
const REGULAR = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
const BOLD = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf');

export interface PdfData {
  reference: string; issuedAt: Date;
  /** Label and value pairs at the top, such as names and the home. */
  details: { label: string; value: string }[];
  lines: { label: string; amount: Kobo; note?: string }[];
  total?: { label: string; amount: Kobo };
  /** Agreement clauses or receipt notes, in order. */
  paragraphs?: { heading?: string; text: string }[];
}
const TITLES = { agreement: 'Tenancy agreement', receipt: 'Receipt', statement: 'Statement' } as const;
export type PdfTemplate = keyof typeof TITLES;

/** The same data always gives the same bytes, so a stored agreement can be checked against its terms version. */
export const renderPdf = (template: PdfTemplate, data: PdfData): Promise<Buffer> => new Promise((resolve, reject) => {
  const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: `${TITLES[template]} ${data.reference}`, Author: 'Kribb', CreationDate: data.issuedAt, ModDate: data.issuedAt } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  const width = doc.page.width - 112;
  const row = (label: string, value: string, font: string) => {
    const height = Math.max(doc.font(font).fontSize(10).heightOfString(label, { width: width * 0.62 }), doc.heightOfString(value, { width: width * 0.36 }));
    if (doc.y + height > doc.page.height - 64) doc.addPage();
    const y = doc.y;
    doc.text(label, 56, y, { width: width * 0.62 });
    doc.text(value, 56 + width * 0.64, y, { width: width * 0.36, align: 'right' });
    doc.x = 56;
    doc.y = y + height + 6;
  };
  doc.font(BOLD).fontSize(20).text(TITLES[template]);
  doc.font(REGULAR).fontSize(10).fillColor('#555').text(`${data.reference} · ${displayLagos(data.issuedAt)}`).fillColor('#000').moveDown(1.5);
  for (const d of data.details) row(d.label, d.value, REGULAR);
  if (data.lines.length > 0) doc.moveDown(1);
  for (const l of data.lines) row(l.note ? `${l.label} (${l.note})` : l.label, displayNaira(l.amount), REGULAR);
  if (data.total) row(data.total.label, displayNaira(data.total.amount), BOLD);
  for (const p of data.paragraphs ?? []) {
    doc.moveDown(0.8);
    if (p.heading) doc.font(BOLD).fontSize(11).text(p.heading, 56, doc.y, { width });
    doc.font(REGULAR).fontSize(10).text(p.text, 56, doc.y, { width, lineGap: 2 });
  }
  doc.end();
});
