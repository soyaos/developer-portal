export async function consumeMoonStream(response: Response, interrupted: string, delta: (content: string) => void, upgrade?: string) {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body?.cancel();
    throw new Error(interrupted);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) throw new Error(interrupted);
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [event, data] = frame.split("\n");
        if (event === "event: done") return;
        if (event === "event: delta" && data?.startsWith("data: ")) {
          const {content} = JSON.parse(data.slice(6)) as {content: string};
          delta(content);
        }
        if (event === "event: error" && data?.startsWith("data: ")) {
          const {error, status} = JSON.parse(data.slice(6)) as {error: string; status: number};
          throw new Error(status === 426 && upgrade ? upgrade : error || interrupted);
        }
      }
      if (buffer.length > 160 << 10) throw new Error(interrupted);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
