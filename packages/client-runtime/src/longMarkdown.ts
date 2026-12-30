const LONG_REPLY_LENGTH = 12_000;

export function shouldDeferMarkdown(text: string, timeline: boolean, live: boolean): boolean {
  return timeline && !live && text.length >= LONG_REPLY_LENGTH;
}

type Row = {
  readonly kind: string;
  readonly message?: { readonly role: string; readonly text: string; readonly streaming?: boolean };
};

export function timelineSizeHint(rows: readonly Row[]): number {
  const count = rows.length;
  if (count > 16) return 90;
  let extra = 0;
  for (const row of rows) {
    if (row.kind !== "message") continue;
    const message = row.message;
    if (
      !message ||
      message.role !== "assistant" ||
      message.streaming ||
      message.text.length < LONG_REPLY_LENGTH
    )
      continue;
    const sampleLength = Math.min(message.text.length, 4096);
    let lines = 1;
    for (let index = 0; index < sampleLength && lines < 180; index++) {
      if (message.text.charCodeAt(index) === 10) lines++;
    }
    extra += Math.max(lines, sampleLength / 100) * 20;
  }
  return extra ? Math.min(1000, 90 + Math.round(extra / count)) : 90;
}
