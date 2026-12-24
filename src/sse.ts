export async function* readSse(bytes: AsyncIterable<Uint8Array>): AsyncIterable<{ event?: string; data: string }> {
  const decoder = new TextDecoder();
  let line = '', event = '', data: string[] = [], cr = false;
  function consume(): { event?: string; data: string } | undefined {
    const current = line; line = '';
    if (current === '') {
      const result = data.length ? (event ? { event, data: data.join('\n') } : { data: data.join('\n') }) : undefined;
      data = []; event = '';
      return result;
    }
    const colon = current.indexOf(':');
    const field = colon < 0 ? current : current.slice(0, colon);
    let value = colon < 0 ? '' : current.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    if (field === 'event') event = value;
    return undefined;
  }
  function* feed(text: string) {
    for (const char of text) {
      if (cr && char === '\n') { cr = false; continue; }
      cr = char === '\r';
      if (char === '\r' || char === '\n') {
        const result = consume(); if (result) yield result;
      } else line += char;
    }
  }
  for await (const chunk of bytes) yield* feed(decoder.decode(chunk, { stream: true }));
  yield* feed(decoder.decode());
}
