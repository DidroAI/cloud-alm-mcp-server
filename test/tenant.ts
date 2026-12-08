import { REQ, US1, US2, FEATURE, DOC, TC2, TENANT } from "../src/demo-data.js";
export * from "../src/demo-data.js";

export type Seen = { url: URL; authorization: string | null };

/**
 * A fake `fetch` answering from `routes` by path (after `/api/`). With
 * `delayMs`, each answer waits that long, and `peak` records the most
 * requests in flight at once.
 */
export function fakeCloudAlm(routes: Record<string, unknown> = TENANT, options: { delayMs?: number } = {}) {
  const seen: Seen[] = [];
  const stats = { inFlight: 0, peak: 0 };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    seen.push({ url, authorization: headers.get("authorization") });
    if (url.pathname.endsWith("/oauth/token"))
      return Response.json({ access_token: "key-token", expires_in: 3600 });
    stats.inFlight++;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    try {
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
    } finally {
      stats.inFlight--;
    }
    const body = routes[url.pathname.replace(/^\/api\//, "")];
    if (body === undefined)
      return Response.json({ message: "Not Found" }, { status: 404 });
    if (body instanceof Response) return body.clone();
    return Response.json(typeof body === "function" ? body(url) : body);
  }) as typeof fetch;
  return { fetch: fetcher, seen, stats };
}

export const NEW_TC = "dddddddd-0000-4000-8000-000000000099";
export const NEW_TASK = "cccccccc-0000-4000-8000-000000000099";
export const NEW_FEATURE = "ffffffff-0000-4000-8000-000000000099";
export const NEW_DOC = "abababab-0000-4000-8000-000000000099";
export const NEW_ACTIVITY = "a1a1a1a1-0000-4000-8000-000000000099";
/** The task assignment linking TC2 to US1 (see `testCase` above). */
export const TC2_LINK = "17171717-0000-4000-8000-000000000000";
export const US1_REQ_RELATION = "e1e1e1e1-0000-4000-8000-000000000001";
export const REQ_DOC_LINK = "d1d1d1d1-0000-4000-8000-000000000001";

export type Write = { method: string; path: string; body: unknown; ifMatch: string | null };
type Row = Record<string, unknown>;

/**
 * The fake tenant with writes: POST, PATCH and DELETE change an in-memory
 * copy and are recorded in `writes` (POSTs also in `posts`). Answers like
 * Cloud ALM: a test case PATCH needs its modifiedAt timestamp in If-Match (else 428), an
 * approved requirement is not deleted (400), a path in `forbid`
 * ("METHOD path-prefix") answers 403 as for a missing scope.
 */
export const TEST_CASE_MODIFIED_AT = "2026-11-12T10:30:45.123456789Z";
const TENANT_ROWS = TENANT;
export function fakeWritableTenant(options: { forbid?: string[] } = {}) {
  const writes: Write[] = [];
  const posts: { path: string; body: unknown }[] = [];
  const rows = new Map<string, Row>();
  // A deep copy: writes must not change TENANT for other tests.
  const TENANT = structuredClone(TENANT_ROWS);
  const many = Array.from({ length: 25 }, (_, i) => `T${i + 1}`);
  const tags = new Map<string, string[]>([[US2, ["Old"]], [US1, many]]);
  for (const t of TENANT["calm-tasks/v1/tasks"] as Row[]) {
    const path = `calm-tasks/v1/tasks/${t.id}`;
    rows.set(path, {
      ...t,
      ...((TENANT[path] as Row | undefined) ?? {}),
      tags: tags.get(String(t.id)) ?? t.tags,
      subStatus: null,
      approvalState: null,
      timeboxId: null,
      assigneeId: null,
      assigneeName: null,
      startDate: null,
      dueDate: null,
      obsolete: false,
    });
  }
  rows.set(`calm-features/v1/Features/${FEATURE}`, { ...(TENANT[`calm-features/v1/Features/${FEATURE}`] as Row) });
  rows.set(`calm-testmanagement/v1/ManualTestCases/${TC2}`, {
    ...(TENANT[`calm-testmanagement/v1/ManualTestCases/${TC2}`] as Row),
    modifiedAt: TEST_CASE_MODIFIED_AT,
  });
  rows.set(`calm-documents/v1/Documents/${DOC}`, { ...((TENANT["calm-documents/v1/Documents"] as { value: Row[] }).value[0] as Row) });
  // Link rows of the Tasks API, with GUID ids as Cloud ALM has.
  const relations = [
    { id: US1_REQ_RELATION, taskId: US1, type: "10", relationTaskId: REQ },
    { id: "e1e1e1e1-0000-4000-8000-000000000002", taskId: US2, type: "10", relationTaskId: REQ },
  ];
  const featureLinks = [
    { id: "f1f1f1f1-0000-4000-8000-000000000001", taskId: REQ, featureId: FEATURE },
    { id: "f1f1f1f1-0000-4000-8000-000000000002", taskId: US2, featureId: FEATURE },
  ];
  const documentLinks = [{ id: REQ_DOC_LINK, taskId: REQ, documentId: DOC }];
  let next = 100;
  const newId = () => `eeeeeeee-0000-4000-8000-000000000${next++}`;
  const statusOk = (type: unknown, status: unknown) => {
    const prefix = ({ CALMREQU: "CIPREQU", CALMUS: "CIPUS", CALMDEF: "CIPDFCT", CALMTASK: "CIPTK" } as Record<string, string>)[String(type)];
    return !prefix || String(status).startsWith(prefix);
  };
  const removeFrom = (list: { id: string }[], id: string) => {
    const at = list.findIndex((x) => x.id === id);
    if (at < 0) return false;
    list.splice(at, 1);
    return true;
  };
  const ofTask = (list: { id: string; taskId: string }[], taskId: string) =>
    list.filter((x) => x.taskId === taskId).map(({ taskId: _, ...rest }) => rest);
  const listOf = (name: string) => (name === "relations" ? relations : name === "featureAssignments" ? featureLinks : documentLinks);

  function write(method: string, path: string, body: Row, ifMatch: string | null): Response {
    const created = (row: Row) => Response.json(row, { status: 201 });
    const casePath = path.match(/^calm-testmanagement\/v1\/ManualTestCases\/[0-9a-f-]{36}(?:\/|$)/)?.[0].replace(/\/$/, "");
    if (casePath && rows.has(casePath)) {
      if (!ifMatch) return Response.json({ message: "Precondition required" }, { status: 428 });
      if (ifMatch !== rows.get(casePath)?.modifiedAt) return Response.json({ message: "Precondition failed" }, { status: 412 });
    }
    if (method === "PATCH") {
      const row = rows.get(path);
      if (!row) return Response.json({ message: "Not Found" }, { status: 404 });
      if (body.status && !statusOk(row.type, body.status))
        return Response.json([{ message: `Task status ID ${body.status} is not valid for the type ID ${row.type}.` }], { status: 400 });
      if (body.statusCode === "APPROVED_FOR_DEPLOYMENT")
        return Response.json({ code: "400", message: "Status code 'APPROVED_FOR_DEPLOYMENT' can't be set via API." }, { status: 400 });
      Object.assign(row, body);
      // Cloud ALM derives a defect's sub-status from its status.
      if (body.status && !body.subStatus && row.type === "CALMDEF") row.subStatus = `DFC_${String(body.status).slice(7)}`;
      if (casePath) row.modifiedAt = "2026-11-12T10:30:46.987654321Z";
      return Response.json(row);
    }
    if (method === "DELETE") {
      const link = /^calm-tasks\/v1\/tasks\/(relations|featureAssignments|documentAssignments)\/(.+)$/.exec(path);
      if (link)
        return removeFrom(listOf(link[1] as string), link[2] as string)
          ? new Response(null, { status: 204 })
          : Response.json([{ message: "Not found" }], { status: 404 });
      if (path.startsWith("calm-testmanagement/v1/TaskAssignments/")) return new Response(null, { status: 204 });
      const row = rows.get(path);
      if (!row) return Response.json([{ message: "Cannot find task" }], { status: 404 });
      if (row.type === "CALMREQU" && row.approvalState === "APPROVED")
        return Response.json([{ message: "Approved requirements cannot be deleted" }], { status: 400 });
      rows.delete(path);
      return new Response(null, { status: 204 });
    }
    if (path === "calm-testmanagement/v1/ManualTestCases") {
      rows.set(`${path}/${NEW_TC}`, {
        uuid: NEW_TC,
        displayId: "8-1-9",
        title: body.title,
        modifiedAt: TEST_CASE_MODIFIED_AT,
        toActivities: [{ title: "Check", sequence: 1, toActions: [{ title: "Open the order", sequence: 1 }] }],
      });
      return created({ uuid: NEW_TC, displayId: "8-1-9" });
    }
    const action = /^calm-testmanagement\/v1\/ManualTestCases\/([0-9a-f-]{36})\/api\.v1\.ExternalTestCaseServiceAPI\.forceDeletionIncludingTestRunsAndResults$/.exec(path);
    if (action) {
      rows.delete(`calm-testmanagement/v1/ManualTestCases/${action[1]}`);
      return Response.json({ value: true });
    }
    if (path === "calm-testmanagement/v1/Activities") {
      const tc = rows.get(`calm-testmanagement/v1/ManualTestCases/${body.parent_ID}`);
      (tc?.toActivities as Row[] | undefined)?.push({ uuid: NEW_ACTIVITY, title: body.title, sequence: body.sequence, toActions: [] });
      return created({ uuid: NEW_ACTIVITY, ...body });
    }
    if (path === "calm-testmanagement/v1/Actions") return created({ uuid: newId(), ...body });
    if (path === "calm-tasks/v1/tasks/updateTags") {
      // Cloud ALM drops a tag differing only in capitals from an existing one.
      const row = rows.get(`calm-tasks/v1/tasks/${body.taskId}`);
      if (row) row.tags = (body.tags as string[]).filter((t) => t !== "old");
      return Response.json(body);
    }
    if (path === "calm-tasks/v1/tasks") {
      rows.set(`${path}/${NEW_TASK}`, { id: NEW_TASK, displayId: "3-99", ...body, tags: [] });
      return created({ id: NEW_TASK, displayId: "3-99" });
    }
    const sub = /^calm-tasks\/v1\/tasks\/([0-9a-f-]{36})\/(relations|featureAssignments|documentAssignments|comments)$/.exec(path);
    if (sub) {
      const taskId = sub[1] as string;
      const id = newId();
      if (sub[2] === "relations") relations.push({ id, taskId, type: String(body.type), relationTaskId: String(body.relationTaskId) });
      if (sub[2] === "featureAssignments") featureLinks.push({ id, taskId, featureId: String(body.featureId) });
      if (sub[2] === "documentAssignments") documentLinks.push({ id, taskId, documentId: String(body.documentId) });
      return created({ id, ...body });
    }
    if (path === "calm-features/v1/Features") {
      rows.set(`${path}/${NEW_FEATURE}`, { uuid: NEW_FEATURE, displayId: "6-9", ...body });
      return created({ uuid: NEW_FEATURE, displayId: "6-9", ...body });
    }
    if (path === "calm-documents/v1/Documents") {
      rows.set(`${path}/${NEW_DOC}`, { uuid: NEW_DOC, displayId: "7-9", ...body });
      return created({ uuid: NEW_DOC, displayId: "7-9" });
    }
    return new Response(null, { status: 201 });
  }

  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\//, "");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    if (method !== "GET") {
      const body = init?.body ? (JSON.parse(String(init.body)) as Row) : undefined;
      writes.push({ method, path, body, ifMatch: headers.get("if-match") });
      if (method === "POST") posts.push({ path, body });
      if ((options.forbid ?? []).some((f) => `${method} ${path}`.startsWith(f)))
        return Response.json([{ message: "Forbidden", status: 403 }], { status: 403 });
      return write(method, path, body ?? {}, headers.get("if-match"));
    }
    const row = rows.get(path);
    if (row) return Response.json(row);
    const sub = /^calm-tasks\/v1\/tasks\/([0-9a-f-]{36})\/(relations|featureAssignments|documentAssignments)$/.exec(path);
    if (sub) return Response.json(ofTask(listOf(sub[2] as string), sub[1] as string));
    if (path === "calm-processmanagement/v1/scopes") return Response.json([{ id: "bbbbbbbb-0000-4000-8000-000000000001", name: "O2C" }]);
    const body = TENANT[path];
    if (body === undefined || /\/(tasks|Features|Documents|ManualTestCases)\/[0-9a-f-]{36}$/.test(path))
      return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json(body);
  }) as typeof fetch;

  return { fetcher, posts, writes };
}
