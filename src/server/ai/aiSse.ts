const encoder = new TextEncoder();

export function encodeAiSse(event: { type: string }) {
  if (!/^[a-z_]+$/.test(event.type)) {
    throw new TypeError("AI SSE event type is invalid");
  }
  const { type, ...data } = event;
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function aiSseResponse(events: AsyncIterable<{ type: string }>) {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of events) {
          controller.enqueue(encoder.encode(encodeAiSse(event)));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(body, {
    headers: {
      "Cache-Control": "no-store, no-transform",
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
  });
}
