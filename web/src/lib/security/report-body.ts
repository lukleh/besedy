import { NextResponse, type NextRequest } from "next/server";
import { checkRateLimit } from "./rate-limit";
import { getRateLimitClientKey, getRequestIp, getRuntimeEnv } from "./request-client";

// The proxy's access log does not see these routes, so a refusal is logged here.
function logRefusal(req: NextRequest, status: number): void {
  console.warn(`[csp-report] ${status} ${req.method} ${req.nextUrl.pathname} ${getRequestIp(req)}`);
}

// These two routes bypass Next's proxy, which otherwise clones and buffers
// incoming upload bodies before the route receives them.
export async function readReportBody(req: NextRequest, limit: number): Promise<string | Response> {
  if (getRuntimeEnv() === "production" &&
      !checkRateLimit(`csp-report:${getRateLimitClientKey(req)}`, 30, 60_000)) {
    logRefusal(req, 429);
    return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "60" } });
  }

  const tooLarge = () => {
    logRefusal(req, 413);
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  };
  if (Number(req.headers.get("content-length")) > limit) return tooLarge();
  if (!req.body) return "";

  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  } finally {
    reader.releaseLock();
  }
}
