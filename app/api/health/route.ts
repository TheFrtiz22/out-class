// THROWAWAY BRANCH, never to be merged: does Vercel deliver a CSV over 4.5 MB? Made-up text only, no database.
import { toCsv } from "@/lib/csv"
export const dynamic = "force-dynamic"
function madeUpCsv(applicants: number) {
  return toCsv(["Name", "Answer 1", "Answer 2", "Answer 3", "Answer 4", "Answer 5"], Array.from({ length: applicants }, (_, i) =>
    [`Student ${i}`, ...Array.from({ length: 5 }, (_, a) => Array.from({ length: 170 }, (_, w) => `made-up "word" ${((i * 7919 + a * 104729 + w * 1299709) % 999983).toString(36)}`).join(" "))]))
}
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams, mode = params.get("mode"), n = Math.min(2000, Number(params.get("n")) || 1000)
  if (mode === "plain" || mode === "stream") {
    const csv = madeUpCsv(n), bytes = new TextEncoder().encode(csv)
    const headers = { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Expected-Bytes": String(bytes.length) }
    if (mode === "plain") return new Response(csv, { headers })
    let at = 0
    return new Response(new ReadableStream({ pull(c) { if (at >= bytes.length) c.close(); else { c.enqueue(bytes.subarray(at, at + 65536)); at += 65536 } } }), { headers })
  }
  const results = []
  for (const [m, count] of [["plain", 100], ["plain", 1000], ["stream", 1000]] as const) {
    const r = await fetch(`https://${request.headers.get("host")}/api/health?mode=${m}&n=${count}`, { headers: { cookie: request.headers.get("cookie") ?? "", "accept-encoding": "identity" }, redirect: "manual" })
    const body = await r.arrayBuffer()
    results.push({ mode: m, count, status: r.status, received: body.byteLength, expected: r.headers.get("x-expected-bytes"), error: r.headers.get("x-vercel-error"), transfer: r.headers.get("transfer-encoding"), length: r.headers.get("content-length") })
  }
  return Response.json(results)
}
