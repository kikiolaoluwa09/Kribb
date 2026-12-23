const stamp = (at: Date): string => at.toISOString().replace(/[-:]|\.\d{3}/g, '');
const escape = (text: string): string => text.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r\n|\r|\n/g, '\\n');
/** RFC 5545: no line over 75 octets, and never cut inside a character. */
const fold = (line: string): string => {
  const lines = [''];
  let size = 0;
  for (const c of line) {
    const bytes = Buffer.byteLength(c);
    if (size + bytes > 74) { lines.push(''); size = 0; }
    lines[lines.length - 1] += c;
    size += bytes;
  }
  return lines.join('\r\n ');
};
export interface CalendarEvent { id: string; status: 'TENTATIVE' | 'CONFIRMED' | 'CANCELLED'; startsAt: Date; endsAt: Date; title: string; location: string; note: string }

export const toIcs = (e: CalendarEvent, now: Date): string => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kribb//Inspections//EN', 'CALSCALE:GREGORIAN', `METHOD:${e.status === 'CANCELLED' ? 'CANCEL' : 'PUBLISH'}`, 'BEGIN:VEVENT',
  `UID:${e.id}@kribb`, `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(e.startsAt)}`, `DTEND:${stamp(e.endsAt)}`, `SUMMARY:${escape(e.title)}`, `LOCATION:${escape(e.location)}`, `DESCRIPTION:${escape(e.note)}`, `STATUS:${e.status}`,
  'END:VEVENT', 'END:VCALENDAR', '',
].map(fold).join('\r\n');
