import { CloudAlm } from "./calm/index.js";
import { createServer } from "./server.js";
import { BASE_URL, TENANT } from "./demo-data.js";

/** The preview's entire SAP transport. Only fixture paths have a response. */
export const fixtureFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if ((init?.method ?? "GET") !== "GET")
    return new Response(null, { status: 405 });
  const path = url.pathname.slice("/api/".length);
  if (!url.href.startsWith(BASE_URL + "/") || !Object.hasOwn(TENANT, path))
    return Response.json({ message: "No example for this API path" }, { status: 404 });
  return Response.json(TENANT[path]);
}) as typeof fetch;

export function demoServer() {
  const reader = new CloudAlm({ baseUrl: BASE_URL, accessToken: "synthetic-preview" }, { fetch: fixtureFetch });
  return createServer(reader, { synthetic: true, writeMode: "off", contentPresentation: "explicit" });
}
