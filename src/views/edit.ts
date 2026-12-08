/**
 * Write tools that change, delete, comment and create features and
 * documents. Like `write.ts`: each reads first, answers a dry run with the
 * exact change (ids, titles, each field before → after), and reads back
 * what Cloud ALM stored. Only what the API allows is offered; the rest is
 * refused with the reason (features cannot be deleted, documents cannot be
 * changed after create, test cases cannot be tagged).
 */
import { type CloudAlm, CloudAlmError, type TaskSummary } from "../calm/index.js";
import { writeResult, writeFailure, type WriteItemOutcome } from "../write-outcome.js";
import { PATHS } from "../calm/client.js";
import { bool, num, plainText, type Row, str } from "../calm/values.js";
import type { CloudAlmWriter } from "../calm/writer.js";
import {
  afterWrite,
  dry,
  dryNote,
  missingCreatedId,
  linkCreatedRecord,
  NOTHING_TO_DO,
  similarTitles,
  gone,
  type Item,
  itemLabel,
  itemsByRef,
  label,
  needing,
  readRow,
  requireComplete,
  snapshot,
  tasksByRef,
  textToHtml,
  type WriteOptions,
  type Change,
  changeItem,
} from "./items.js";
import type { Snapshot } from "./snapshot.js";
import { capital, clipped, documentType, featureStatus, short, statusLabel, typeLabel } from "./text.js";

type Step = { title: string; description: string; expected: string; evidence?: boolean };

const PRIORITIES: Record<number, string> = { 10: "very high", 20: "high", 30: "medium", 40: "low" };
const priorityText = (p: unknown) => {
  const n = num(p);
  return n === null ? "none" : `${n} ${PRIORITIES[n] ?? ""}`.trim();
};
const words = (s: string) => s.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
const codeText = (s: unknown) => (typeof s === "string" && s ? s.toLowerCase().replaceAll("_", " ") : null);

// ---- Task status -----------------------------------------------------------

type StatusChange = { status: string; subStatus?: string; approvalState?: string };

/** Plain words → the status suffix shared by all task types. */
const PLAIN_STATUS: Record<string, string> = {
  open: "OPEN",
  new: "OPEN",
  "to do": "OPEN",
  "in progress": "INP",
  blocked: "BLK",
  "in review": "REV",
  done: "DONE",
  closed: "DONE",
  completed: "DONE",
  "not relevant": "NO",
  cancelled: "NO",
  canceled: "NO",
};

/**
 * Status codes per task type: code prefix and which plain states exist
 * (DONE is CLOSE for most types; not relevant is NR for quality gates).
 * Checked on the eu20 tenant 2026-11-13 for project tasks, user stories,
 * requirements and defects; the others follow SAP's code lists.
 */
const TASK_STATUS: Record<string, { prefix: string; states: Record<string, string> }> = {
  CALMTASK: { prefix: "CIPTK", states: { OPEN: "OPEN", INP: "INP", BLK: "BLK", REV: "REV", DONE: "CLOSE", NO: "NO" } },
  CALMTMPL: { prefix: "CIPTK", states: { OPEN: "OPEN", INP: "INP", BLK: "BLK", REV: "REV", DONE: "CLOSE", NO: "NO" } },
  CALMST: { prefix: "CIPTK", states: { OPEN: "OPEN", INP: "INP", BLK: "BLK", REV: "REV", DONE: "CLOSE", NO: "NO" } },
  CALMUS: { prefix: "CIPUS", states: { OPEN: "OPEN", INP: "INP", BLK: "BLK", REV: "REV", DONE: "CLOSE", NO: "NO" } },
  CALMREQU: { prefix: "CIPREQU", states: { OPEN: "OPEN", INP: "INP", BLK: "BLK", DONE: "CLOSE", NO: "NO" } },
  CALMDEF: { prefix: "CIPDFCT", states: { OPEN: "OPEN", INP: "INP", BLK: "BLK", DONE: "DONE" } },
  CALMRISK: { prefix: "CIPRI", states: { OPEN: "OPEN", INP: "INP", DONE: "DONE" } },
  CALMQGATE: { prefix: "CIPQG", states: { OPEN: "OPEN", BLK: "BLK", DONE: "DONE", NO: "NR" } },
};

/** Requirement states beyond the plain ones: they set the approval too. */
const REQUIREMENT_STATUS: Record<string, StatusChange> = {
  "to be approved": { status: "CIPREQUINP", subStatus: "TO_BE_APPROVED", approvalState: "READY_4_APPR" },
  approved: { status: "CIPREQUINP", subStatus: "IN_PLANNING", approvalState: "APPROVED" },
  "in planning": { status: "CIPREQUINP", subStatus: "IN_PLANNING", approvalState: "APPROVED" },
  "in realization": { status: "CIPREQUINP", subStatus: "IN_REALIZATION", approvalState: "APPROVED" },
  "in implementation": { status: "CIPREQUINP", subStatus: "IN_REALIZATION", approvalState: "APPROVED" },
  "approved for deployment": { status: "CIPREQUINP", subStatus: "APPROVED_FOR_DEPLOYMENT", approvalState: "APPROVED" },
  "ready for deployment": { status: "CIPREQUINP", subStatus: "APPROVED_FOR_DEPLOYMENT", approvalState: "APPROVED" },
  rejected: { status: "CIPREQUNO", approvalState: "REJECTED" },
};

const PLAIN_NAMES: Record<string, string> = { OPEN: "open", INP: "in progress", BLK: "blocked", REV: "in review", DONE: "done", NO: "not relevant" };

function taskStatus(type: string, wanted: string): StatusChange {
  const w = words(wanted);
  const table = TASK_STATUS[type];
  if (!table) throw new CloudAlmError("bad_request", `the status of a ${typeLabel(type)} cannot be set by this server`);
  const raw = wanted.trim().toUpperCase();
  if (raw.startsWith(table.prefix) && Object.values(table.states).includes(raw.slice(table.prefix.length)))
    return { status: raw };
  if (type === "CALMREQU" && REQUIREMENT_STATUS[w]) return { ...(REQUIREMENT_STATUS[w] as StatusChange) };
  if (type === "CALMDEF" && (w === "retest" || w === "retest required"))
    return { status: "CIPDFCTINP", subStatus: "DFC_RETEST_REQ" };
  const plain = PLAIN_STATUS[w];
  const suffix = plain ? table.states[plain] : undefined;
  if (!suffix) {
    const offered = Object.keys(table.states).map((k) => PLAIN_NAMES[k]);
    if (type === "CALMREQU") offered.push(...Object.keys(REQUIREMENT_STATUS));
    if (type === "CALMDEF") offered.push("retest");
    throw new CloudAlmError("bad_request", `a ${typeLabel(type)} has no status "${wanted}"; it takes ${offered.join(", ")}`);
  }
  return { status: `${table.prefix}${suffix}` };
}

/** Sub-statuses that say more than the status; others are left out. */
const SUB_STATUS: Record<string, string> = {
  TO_BE_APPROVED: "to be approved",
  IN_PLANNING: "in planning",
  IN_REALIZATION: "in realization",
  APPROVED_FOR_DEPLOYMENT: "approved for deployment",
  DFC_RETEST_REQ: "retest required",
  DFC_POSTPONE: "postponed",
};
const READY_4_APPR = "ready for approval";

const taskStatusText = (row: Row) => {
  const status = statusLabel(str(row.status));
  const approval = str(row.approvalState);
  const extra = [
    SUB_STATUS[str(row.subStatus) ?? ""],
    approval ? `approval ${approval === "READY_4_APPR" ? READY_4_APPR : codeText(approval)}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return extra ? `${status} (${extra})` : status;
};

// ---- Feature status --------------------------------------------------------

const FEATURE_STATUS: Record<string, string> = {
  "in specification": "CREATED",
  created: "CREATED",
  open: "CREATED",
  "not planned": "NOT_PLANNED",
  "not relevant": "NOT_PLANNED",
  "in realization": "IN_REALIZATION",
  "in implementation": "IN_REALIZATION",
  "in progress": "IN_REALIZATION",
  "in testing": "IN_TESTING",
  "successfully tested": "SUCCESSFULLY_TESTED",
  tested: "SUCCESSFULLY_TESTED",
  deployed: "CONFIRMED",
  confirmed: "CONFIRMED",
  done: "CONFIRMED",
};

/**
 * Feature status changes Cloud ALM accepts, as answered by the eu20 tenant
 * (2026-11-13); other changes from these states answer 400. Ready for
 * production (APPROVED_FOR_DEPLOYMENT) cannot be set through the API at all.
 */
const FEATURE_NEXT: Record<string, string[]> = {
  IN_REALIZATION: ["IN_TESTING"],
  IN_TESTING: ["SUCCESSFULLY_TESTED", "IN_REALIZATION"],
  SUCCESSFULLY_TESTED: ["IN_REALIZATION"],
};

function featureCode(wanted: string): string {
  const w = words(wanted);
  const raw = wanted.trim().toUpperCase().replace(/\s+/g, "_");
  if (raw === "APPROVED_FOR_DEPLOYMENT" || w === "ready for production" || w === "approved for deployment")
    throw new CloudAlmError("bad_request", "Cloud ALM does not let the API set a feature to ready for production (approved for deployment); do that in the Cloud ALM UI");
  const code = FEATURE_STATUS[w] ?? (Object.values(FEATURE_STATUS).includes(raw) ? raw : undefined);
  if (!code)
    throw new CloudAlmError("bad_request", `a feature has no status "${wanted}"; it takes in specification, not planned, in realization, in testing, successfully tested, deployed`);
  return code;
}

// ---- calm_update -----------------------------------------------------------

export type UpdateInput = {
  ids: string[];
  title?: string;
  description?: string;
  status?: string;
  priority?: number;
  assignee?: string;
  startDate?: string;
  dueDate?: string;
  timebox?: string;
  obsolete?: boolean;
  prepared?: boolean;
  addActivity?: { title: string; steps: Step[] };
  /** Tasks: a comment added with the change, under the same approval. */
  comment?: string;
  projectId?: string;
  dryRun?: boolean;
};
type Field = Exclude<keyof UpdateInput, "ids" | "projectId" | "dryRun">;

const FIELDS: Record<Item["kind"], Field[]> = {
  task: ["title", "description", "status", "priority", "assignee", "startDate", "dueDate", "timebox", "obsolete", "comment"],
  feature: ["title", "description", "status", "priority"],
  testCase: ["title", "prepared", "priority", "addActivity"],
  document: [],
};
const KIND_NAME: Record<Item["kind"], string> = { task: "task", feature: "feature", testCase: "manual test case", document: "document" };

/** One field's part of the PATCH body, and how to show it from a row. */
type Part = {
  field: string;
  body: Record<string, unknown>;
  show: (row: Row) => string;
  /** The whole value for the approval card, where `show` shortens it. */
  full?: (row: Row) => string;
  /** Whether a read-back row holds what was sent; default: every body key equal. */
  stored?: (row: Row) => boolean;
};
type Planned = {
  item: Item;
  path: string;
  scope: string;
  before: Row;
  parts: Part[];
  ifMatch?: string;
  notes: string[];
  /** Done after the PATCH (test case activities). */
  /** A step after the fields. `detail` is its whole text for the approval card, where `line` shortens it. */
  extra?: { line: string; detail?: string; run: () => Promise<string | WriteItemOutcome> };
};

const changed = (row: Row, part: Part) => Object.entries(part.body).some(([k, v]) => (row[k] ?? null) !== v);
const lineOf = (part: Part, before: Row, after: Row) => `${part.field}: ${part.show(before)} → ${part.show(after)}`;

function refuseFields(items: Item[], input: UpdateInput) {
  const given = (Object.keys(input) as (keyof UpdateInput)[]).filter(
    (k): k is Field => !["ids", "projectId", "dryRun"].includes(k) && input[k] !== undefined,
  );
  if (!given.length) throw new CloudAlmError("bad_request", "give at least one change (title, description, status, priority…)");
  if (given.includes("title") && items.length > 1)
    throw new CloudAlmError("bad_request", "a title is changed one item at a time");
  const problems: string[] = [];
  for (const item of items) {
    if (item.kind === "document") {
      problems.push(
        `${itemLabel(item)}: a document cannot be changed through the Cloud ALM API (title, content, status, priority and type are fixed at create); delete it and create it again`,
      );
      continue;
    }
    if (item.kind === "testCase" && item.testCase.kind === "automated") {
      problems.push(`${itemLabel(item)}: automated test cases cannot be changed through the API`);
      continue;
    }
    const allowed = FIELDS[item.kind];
    const wrong = given.filter((f) => !allowed.includes(f));
    if (wrong.length)
      problems.push(`${itemLabel(item)}: a ${KIND_NAME[item.kind]} has no ${wrong.join(", ")} to change (it takes ${allowed.join(", ")})`);
  }
  if (problems.length) throw new CloudAlmError("bad_request", problems.join("; "));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function planTask(calm: CloudAlm, writer: CloudAlmWriter, snap: Snapshot, item: Item & { kind: "task" }, input: UpdateInput): Promise<Planned> {
  const t = item.task;
  const before = await readRow(calm, `${PATHS.tasks}/${t.id}`);
  const type = str(before.type) ?? t.type ?? "";
  const parts: Part[] = [];
  const notes: string[] = [];
  if (input.title !== undefined) parts.push({ field: "title", body: { title: input.title.trim() }, show: (r) => `"${short(str(r.title), 80)}"`, full: (r) => str(r.title) ?? "" });
  if (input.description !== undefined)
    parts.push({
      field: "description",
      body: { description: textToHtml(input.description) },
      show: (r) => `"${short(plainText(r.description) ?? "", 80)}"`,
      full: (r) => plainText(r.description) ?? "",
      stored: (r) => plainText(r.description) === plainText(textToHtml(input.description ?? "")),
    });
  if (input.status !== undefined) {
    const change = taskStatus(type, input.status);
    const approval = str(before.approvalState);
    if (approval === "APPROVED" && change.approvalState && change.approvalState !== "APPROVED")
      throw new CloudAlmError("bad_request", `${t.displayId} is approved; Cloud ALM does not let an approval go back (to be approved, rejected)`);
    if (approval === "APPROVED" && change.approvalState === "APPROVED") delete change.approvalState;
    if (change.approvalState === "APPROVED")
      notes.push(`${t.displayId} becomes approved: an approval cannot be undone through the API, and an approved requirement cannot be deleted`);
    parts.push({ field: "status", body: change, show: taskStatusText });
  }
  if (input.priority !== undefined) parts.push({ field: "priority", body: { priorityId: input.priority }, show: (r) => priorityText(r.priorityId) });
  if (input.assignee !== undefined) {
    const who = input.assignee.trim();
    parts.push({
      field: "assignee",
      body: { assigneeId: who && who.toLowerCase() !== "none" ? who : null },
      show: (r) => str(r.assigneeName) ?? str(r.assigneeId) ?? "nobody",
    });
  }
  for (const field of ["startDate", "dueDate"] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (value && !DATE.test(value)) throw new CloudAlmError("bad_request", `${field} must be YYYY-MM-DD, or empty to clear it`);
    parts.push({ field, body: { [field]: value || null }, show: (r) => str(r[field]) ?? "none" });
  }
  if (input.timebox !== undefined) {
    const boxes = await snap.timeboxes();
    const wanted = input.timebox.trim().toLowerCase();
    const box = boxes.find((b) => b.id.toLowerCase() === wanted) ?? boxes.find((b) => (b.name ?? "").toLowerCase() === wanted);
    if (!box)
      throw new CloudAlmError("bad_request", `no timebox "${input.timebox}" in the project; it has ${boxes.map((b) => b.name).filter(Boolean).join(", ")}`);
    const name = (r: Row) => {
      const id = str(r.timeboxId);
      return id ? (boxes.find((b) => b.id === id)?.name ?? str(r.timeboxName) ?? id) : "none";
    };
    parts.push({ field: "timebox", body: { timeboxId: box.id }, show: name });
  }
  if (input.obsolete !== undefined) parts.push({ field: "obsolete", body: { obsolete: input.obsolete }, show: (r) => (r.obsolete === true ? "yes" : "no") });
  const text = input.comment?.trim();
  const extra = text
    ? {
        line: `comment: "${clipped(text, 300)}"`,
        detail: text,
        run: async () => {
          await needing("tasks.write", () => writer.post(`${PATHS.tasks}/${t.id}/comments`, { text: textToHtml(text) }));
          return "comment added";
        },
      }
    : undefined;
  return { item, path: `${PATHS.tasks}/${t.id}`, scope: "tasks.write", before, parts, notes, ...(extra ? { extra } : {}) };
}

async function planFeature(calm: CloudAlm, item: Item & { kind: "feature" }, input: UpdateInput): Promise<Planned> {
  const f = item.feature;
  const before = await readRow(calm, `${PATHS.features}/${f.id}`);
  const parts: Part[] = [];
  if (input.title !== undefined) parts.push({ field: "title", body: { title: input.title.trim() }, show: (r) => `"${short(str(r.title), 80)}"`, full: (r) => str(r.title) ?? "" });
  if (input.description !== undefined) {
    if (/<img\b/i.test(String(before.description ?? "")))
      throw new CloudAlmError(
        "bad_request",
        `${f.displayId}'s description holds images; Cloud ALM cannot save a new description for it through the API (it answers 500). Change it in the Cloud ALM UI`,
      );
    const html = textToHtml(input.description);
    parts.push({
      field: "description",
      body: { description: html },
      show: (r) => `"${short(plainText(r.description) ?? "", 80)}"`,
      full: (r) => plainText(r.description) ?? "",
      stored: (r) => plainText(r.description) === plainText(html),
    });
  }
  if (input.status !== undefined) {
    const code = featureCode(input.status);
    const from = str(before.statusCode) ?? "";
    const next = FEATURE_NEXT[from];
    if (code !== from && next && !next.includes(code))
      throw new CloudAlmError(
        "bad_request",
        `Cloud ALM does not let a feature go from ${featureStatus(from)} to ${featureStatus(code)}; from ${featureStatus(from)} it allows ${next.map(featureStatus).join(", ")}`,
      );
    parts.push({ field: "status", body: { statusCode: code }, show: (r) => featureStatus(str(r.statusCode)) });
  }
  if (input.priority !== undefined) parts.push({ field: "priority", body: { priorityCode: input.priority }, show: (r) => priorityText(r.priorityCode) });
  return { item, path: `${PATHS.features}/${f.id}`, scope: "features.write", before, parts, notes: [] };
}

const activitiesOf = (row: Row) => (Array.isArray(row.toActivities) ? (row.toActivities as Row[]) : []);

async function planTestCase(
  calm: CloudAlm,
  writer: CloudAlmWriter,
  item: Item & { kind: "testCase" },
  input: UpdateInput,
): Promise<Planned> {
  const tc = item.testCase;
  const before = await readRow(calm, `${PATHS.manualTestCases}/${tc.id}`, { $expand: "toActivities($expand=toActions)" });
  const parts: Part[] = [];
  if (input.title !== undefined) parts.push({ field: "title", body: { title: input.title.trim() }, show: (r) => `"${short(str(r.title), 80)}"`, full: (r) => str(r.title) ?? "" });
  if (input.prepared !== undefined) parts.push({ field: "prepared", body: { isPrepared: input.prepared }, show: (r) => (bool(r.isPrepared) ? "yes" : "no") });
  if (input.priority !== undefined) parts.push({ field: "priority", body: { priorityCode: input.priority }, show: (r) => priorityText(r.priorityCode) });
  const planned: Planned = { item, path: `${PATHS.manualTestCases}/${tc.id}`, scope: "testcases.write", before, parts, notes: [] };
  // SAP checks the test case's exact timestamp, including fractional seconds.
  if (typeof before.modifiedAt === "string") planned.ifMatch = before.modifiedAt;
  const add = input.addActivity;
  if (add) {
    const activities = activitiesOf(before);
    const sequence = activities.reduce((n, a) => Math.max(n, num(a.sequence) ?? 0), 0) + 1;
    planned.extra = {
      line: `activities: ${activities.length} → ${activities.length + 1} (adds "${short(add.title, 60)}" as activity ${sequence} with ${add.steps.length} steps: ${add.steps.map((s) => `"${short(s.title, 40)}"`).join(", ")})`,
      detail: [`${sequence}. ${add.title}`, ...add.steps.map((st, j) => `   ${sequence}.${j + 1} ${st.title} — do: ${st.description} — expect: ${st.expected}${st.evidence ? " [evidence]" : ""}`)].join("\n"),
      run: async () => {
        const created = (await needing("testcases.write", () =>
          writer.post("calm-testmanagement/v1/Activities", { parent_ID: tc.id, title: add.title, sequence, isInScope: true }),
        )) as { uuid?: string } | null;
        const activityId = str(created?.uuid);
        if (!activityId) return { item: add.title, status: "partial", detail: `Activity "${add.title}" sent, but Cloud ALM did not return its id; its steps were not added` };
        let steps = 0;
        try {
          for (const [j, s] of add.steps.entries()) {
            await writer.post("calm-testmanagement/v1/Actions", {
              parent_ID: activityId,
              title: s.title,
              description: s.description,
              expectedResult: s.expected,
              sequence: j + 1,
              isEvidenceRequired: s.evidence ?? false,
            });
            steps++;
          }
        } catch (error) {
          const why = error instanceof CloudAlmError ? error.reason : "unexpected error";
          return { item: add.title, status: "partial", detail: `Created activity "${short(add.title, 60)}" (${activityId}). Confirmed ${steps} of ${add.steps.length} steps before step ${steps + 1} failed: ${why}. Read the activity before adding any remaining steps.` };
        }
        const back = await afterWrite("reading it back", () =>
          readRow(calm, `${PATHS.manualTestCases}/${tc.id}`, { $expand: "toActivities($expand=toActions)" }),
        );
        const count = typeof back === "string" ? back : `${activitiesOf(back).length} activities stored`;
        const detail = `activities: ${activitiesOf(before).length} → added "${short(add.title, 60)}" with ${steps} steps (${count})`;
        return typeof back === "string" ? { item: add.title, status: "unconfirmed", detail } : detail;
      },
    };
  }
  return planned;
}

/**
 * Change 1–20 items with the same changes: tasks, features, manual test
 * cases. Reads each, PATCHes only the fields that differ, reads back, and
 * answers before → after per field.
 */
export async function update(calm: CloudAlm, writer: CloudAlmWriter, input: UpdateInput, o: WriteOptions) {
  const snap = await snapshot(calm, input.projectId, o);
  const items = await itemsByRef(snap, input.ids);
  refuseFields(items, input);
  const plans: Planned[] = [];
  for (const item of items) {
    if (item.kind === "task") plans.push(await planTask(calm, writer, snap, item, input));
    else if (item.kind === "feature") plans.push(await planFeature(calm, item, input));
    else if (item.kind === "testCase") plans.push(await planTestCase(calm, writer, item, input));
  }
  o.reviewPlan?.({ project: snap.project.id, items: plans.map(p => ({
    path: p.path, item: changeItem(p.item), notes: p.notes, ifMatch: p.ifMatch,
    fields: p.parts.map(part => ({
      before: Object.fromEntries(Object.keys(part.body).map(key => [key, p.before[key] ?? null])),
      after: part.body,
    })),
    activityState: input.addActivity ? p.before.toActivities : undefined,
  })), comment: input.comment, activity: input.addActivity });
  const lines: string[] = [];
  const isDry = dry(o, input.dryRun);
  const noop = (p: Planned) => !p.extra && !p.parts.some((part) => changed(p.before, part));
  if (plans.length && plans.every(noop))
    return `${NOTHING_TO_DO} ${plans.map((p) => `${itemLabel(p.item)} already has ${p.parts.map((part) => `${part.field} ${part.show(p.before)}`).join(", ")}`).join("; ")}.`;
  if (isDry) lines.push(`${dryNote(o)} Would change:`);
  let firstError: unknown;
  const outcomes: WriteItemOutcome[] = [];
  for (const p of plans) {
    const todo = p.parts.filter((part) => changed(p.before, part));
    const head = itemLabel(p.item);
    if (!todo.length && !p.extra) {
      outcomes.push({ item: head, status: "unchanged", detail: "Already had the requested values." });
      lines.push(`${head}: no change (${p.parts.map((part) => `${part.field} already ${part.show(p.before)}`).join(", ")})`);
      continue;
    }
    const body = Object.assign({}, ...todo.map((part) => part.body)) as Record<string, unknown>;
    // Fields Cloud ALM derives (assignee name, a status's sub-status) are unknown until read back.
    const plannedRow: Row = {
      ...p.before,
      ...body,
      ...("assigneeId" in body ? { assigneeName: null } : {}),
      ...("status" in body && !("subStatus" in body) ? { subStatus: null } : {}),
    };
    if (isDry) {
      lines.push(`${head}:`);
      for (const part of todo) lines.push(`  ${lineOf(part, p.before, plannedRow)}`);
      if (p.extra) lines.push(`  ${p.extra.line}`);
      for (const n of p.notes) lines.push(`  Note: ${n}`);
      continue;
    }
    const out: string[] = [];
    let patched = false;
    let status: WriteItemOutcome["status"] = "written";
    try {
      if (todo.length) {
        await needing(p.scope, () => writer.patch(p.path, body, p.ifMatch ? { ifMatch: p.ifMatch } : {})).catch((error) => {
          if (error instanceof CloudAlmError && error.code === "bad_request" && "assigneeId" in body && /processor/i.test(error.reason))
            throw new CloudAlmError("bad_request", `${error.reason} The assignee must be the user id of a member of the project team`, error.status);
          throw error;
        });
        patched = true;
        const after = await afterWrite("reading it back", () =>
          readRow(calm, p.path, p.item.kind === "testCase" ? { $expand: "toActivities" } : undefined),
        );
        for (const part of todo) {
          if (typeof after === "string") {
            status = "unconfirmed";
            out.push(`  ${lineOf(part, p.before, plannedRow)} (sent; ${after})`);
            continue;
          }
          const kept = !(part.stored ? part.stored(after) : Object.entries(part.body).every(([k, v]) => (after[k] ?? null) === v));
          if (kept) status = "partial";
          out.push(`  ${lineOf(part, p.before, after)}${kept ? ` (asked for ${part.show(plannedRow)}; Cloud ALM stored this)` : ""}`);
        }
      }
      if (p.extra) {
        const extra = await p.extra.run();
        if (typeof extra !== "string") status = extra.status;
        out.push(`  ${typeof extra === "string" ? extra : extra.detail}`);
      }
      outcomes.push({ item: head, status, detail: out.join("\n").trim() });
      lines.push(`${head}:`, ...out);
    } catch (error) {
      const why = error instanceof CloudAlmError ? `${error.code}: ${error.reason}` : "unexpected error";
      if (patched) {
        // The fields were written; only the step after them failed.
        lines.push(`${head}:`, ...out, `  ${p.extra?.line ?? "the next step"}: not confirmed (${why}); the changes above were written. Check the item before trying that part again.`);
        outcomes.push({ item: head, status: "partial", detail: `Fields written. ${p.extra?.line ?? "Follow-up"} not confirmed: ${why}` });
        continue;
      }
      firstError ??= error;
      const row = writeFailure(head, error);
      outcomes.push(row);
      lines.push(`${head}: update ${row.status} (${why})`);
    }
  }
  if (firstError && outcomes.every(row => row.status === "failed" || row.status === "unchanged")) throw firstError;
  if (isDry) {
    // The same plan as the text, as data for the approval card.
    const change: Change = {
      kind: "update",
      project: { id: snap.project.id, name: snap.project.name },
      items: plans.map((p) => {
        const todo = p.parts.filter((part) => changed(p.before, part));
        const planned: Row = { ...p.before, ...Object.assign({}, ...todo.map((part) => part.body)) };
        return {
          ...changeItem(p.item),
          op: "update" as const,
          fields: [
            ...todo.map((part) => {
              // The card shows long text whole; the lines for the assistant shorten it.
              // A whole value is shown as it is: a title "None" is a title, not an empty field.
              const show = (row: Row) => (part.full ? part.full(row) : cardValue(part.show(row), LABEL_FIELDS.has(part.field)));
              const before = show(p.before);
              return { field: FIELD_NAMES[part.field] ?? part.field, ...(before ? { before } : {}), after: show(planned) };
            }),
            ...(p.extra ? [extraField(p.extra)] : []),
          ],
          ...(p.notes.length ? { note: p.notes.join(" ") } : {}),
        };
      }),
    };
    return { text: lines.join("\n"), data: { change } };
  }
  return writeResult(lines.join("\n"), outcomes);
}

/** Field names as the Cloud ALM UI shows them. */
const FIELD_NAMES: Record<string, string> = {
  title: "Title",
  description: "Description",
  status: "Status",
  priority: "Priority",
  assignee: "Assignee",
  startDate: "Start date",
  dueDate: "Due date",
  timebox: "Timebox",
  obsolete: "Obsolete",
  prepared: "Prepared",
};
/** Fields whose value is one of Cloud ALM's own labels, not text someone typed. */
const LABEL_FIELDS = new Set(["status", "priority", "obsolete", "prepared"]);
/**
 * A value for the card: no priority codes ("10 very high" → "Very high"), nothing for none. A label stands alone
 * in its cell, so it starts with a capital; a name or a date someone entered is shown as it is.
 */
const cardValue = (v: string, label = false) => {
  if (/^(none|empty|—|-)$/i.test(v.trim())) return "";
  const shown = v.replace(/^\d{2} (very high|high|medium|low)$/, "$1");
  return label || shown === "nobody" ? capital(shown) : shown;
};
/** The step after the fields (a comment, a new activity) as one added value. */
function extraField(extra: { line: string; detail?: string }): { field: string; after: string } {
  if (extra.line.startsWith("comment: ")) return { field: "New comment", after: extra.detail ?? extra.line };
  return { field: "Then", after: capital(extra.detail ? `${extra.line}\n${extra.detail}` : extra.line) };
}

// ---- calm_delete -----------------------------------------------------------

type DeletePlan = { item: Item; state?: Row; line: string; run: () => Promise<string | WriteItemOutcome> };

/**
 * Delete tasks (or with `soft`, mark them obsolete, which SAP recommends),
 * manual test cases (`force` also deletes their runs and results) and
 * documents. Features cannot be deleted through the API.
 */
export async function remove(
  calm: CloudAlm,
  writer: CloudAlmWriter,
  input: { ids: string[]; soft?: boolean; force?: boolean; projectId?: string; dryRun?: boolean },
  o: WriteOptions,
) {
  const snap = await snapshot(calm, input.projectId, o);
  const items = await itemsByRef(snap, input.ids);
  const refused: string[] = [];
  for (const item of items) {
    if (item.kind === "feature")
      refused.push(`${itemLabel(item)}: features cannot be deleted through the Cloud ALM API; set it to not planned with calm_update (allowed from in specification)`);
    else if (item.kind === "testCase" && item.testCase.kind === "automated")
      refused.push(`${itemLabel(item)}: automated test cases cannot be deleted through the API`);
    else if (input.soft && item.kind !== "task")
      refused.push(`${itemLabel(item)}: soft applies to tasks only (it marks them obsolete)`);
    else if (input.force && item.kind !== "testCase")
      refused.push(`${itemLabel(item)}: force applies to test cases only (it deletes their runs and results)`);
  }
  if (refused.length) throw new CloudAlmError("bad_request", refused.join("; "));
  const plans: DeletePlan[] = [];
  for (const item of items) plans.push(await deletePlan(calm, writer, snap, item, input));
  // Warn about what a bulk delete takes with it.
  const warnings: string[] = [];
  const hardTasks = items.filter((i): i is Item & { kind: "task" } => i.kind === "task" && !input.soft);
  if (hardTasks.length) {
    const tasks = await snap.tasks();
    const byType = new Map<string, number>();
    for (const i of hardTasks) byType.set(i.task.type ?? "", (byType.get(i.task.type ?? "") ?? 0) + 1);
    for (const [type, n] of byType) {
      const all = tasks.filter((t) => t.type === type).length;
      if (n === all && n > 1) warnings.push(`this deletes every ${typeLabel(type)} in the project (${n} of ${n})`);
    }
    const links = await snap.defects().catch(() => null);
    const fromTests = hardTasks.filter((i) => links?.byDefect.has(i.task.id.toLowerCase())).length;
    if (fromTests) warnings.push(`${fromTests} of them record a failed test (their test case loses its defect)`);
    warnings.push(`marking ${hardTasks.length === 1 ? "it" : "them"} obsolete instead can be undone (SAP recommends it)`);
  }
  o.reviewPlan?.({ project: snap.project.id, warnings,
    items: plans.map(p => ({ item: p.item, state: p.state, operation: p.line })) });
  if (dry(o, input.dryRun)) {
    const text = [`${dryNote(o)} Would:`, ...plans.map((p) => `- ${p.line}`), ...(warnings.length ? [`Warning: ${warnings.join("; ")}.`] : [])].join("\n");
    const soft = input.soft === true;
    const change: Change = {
      kind: soft ? "update" : "delete",
      irreversible: !soft,
      project: { id: snap.project.id, name: snap.project.name },
      items: plans.map((p) => ({
        ...changeItem(p.item),
        op: soft ? ("update" as const) : ("delete" as const),
        ...(soft ? { fields: [{ field: "Obsolete", before: "No", after: "Yes" }] } : {}),
        note: p.line,
      })),
      ...(warnings.length ? { warnings } : {}),
    };
    return { text, data: { change } };
  }
  const lines: string[] = [];
  const outcomes: WriteItemOutcome[] = [];
  let firstError: unknown;
  for (const p of plans) {
    try {
      const result = await p.run();
      const row: WriteItemOutcome = typeof result === "string" ? { item: itemLabel(p.item), status: "written", detail: result } : result;
      outcomes.push(row);
      lines.push(row.detail);
    } catch (error) {
      firstError ??= error;
      const row = writeFailure(itemLabel(p.item), error);
      outcomes.push(row);
      lines.push(`${row.item}: deletion ${row.status} (${row.detail})`);
    }
  }
  if (firstError && outcomes.every(row => row.status === "failed" || row.status === "unchanged")) throw firstError;
  return writeResult(lines.join("\n"), outcomes);
}

const goneNote = async (what: string, read: () => Promise<unknown>) => {
  const check = await gone(read);
  if (check === true) return `Deleted ${what}.`;
  const detail = check === false ? `${what}: Cloud ALM accepted the delete, but it still reads back` : `Deletion accepted for ${what} (${check}).`;
  return { item: what, status: "unconfirmed" as const, detail };
};

async function deletePlan(
  calm: CloudAlm,
  writer: CloudAlmWriter,
  snap: Snapshot,
  item: Item,
  input: { soft?: boolean; force?: boolean },
): Promise<DeletePlan> {
  const name = itemLabel(item);
  if (item.kind === "task") {
    const path = `${PATHS.tasks}/${item.id}`;
    const row = await readRow(calm, path);
    if (input.soft) {
      if (row.obsolete === true)
        return { item, state: row, line: `${name}: already obsolete, nothing to do`, run: async () => ({ item: name, status: "unchanged", detail: `${name}: already obsolete.` }) };
      return {
        item, state: row,
        line: `mark ${name} obsolete (soft delete: it stays, with its links and history; obsolete: no → yes)`,
        run: async () => {
          await needing("tasks.write", () => writer.patch(path, { obsolete: true }));
          const back = await afterWrite("reading it back", () => readRow(calm, path));
          if (typeof back === "string" || back.obsolete !== true)
            return { item: name, status: "unconfirmed", detail: typeof back === "string" ? back : "SAP still shows the item as active." };
          return `Marked ${name} obsolete: obsolete yes.`;
        },
      };
    }
    if (row.type === "CALMREQU" && row.approvalState === "APPROVED")
      throw new CloudAlmError("bad_request", `${name} is approved; Cloud ALM does not delete approved requirements. Use soft: true to mark it obsolete`);
    return {
      item, state: row,
      line: `delete ${name} (status ${statusLabel(str(row.status))}) with its comments and links; cannot be undone`,
      run: async () => {
        await needing("tasks.write", () => writer.delete(path));
        return goneNote(name, () => readRow(calm, path));
      },
    };
  }
  if (item.kind === "testCase") {
    const path = `${PATHS.manualTestCases}/${item.id}`;
    const row = await readRow(calm, path, { $expand: "toActivities($expand=toActions),toTaskAssignments" });
    const activities = activitiesOf(row);
    const steps = activities.reduce((n, a) => n + (Array.isArray(a.toActions) ? a.toActions.length : 0), 0);
    const tasks = await snap.tasks();
    const links = (Array.isArray(row.toTaskAssignments) ? (row.toTaskAssignments as Row[]) : []).map(
      (r) => str(r.taskDisplayId) ?? tasks.find((t) => t.id === r.taskId)?.displayId ?? str(r.taskId),
    );
    const what = `${name} (${activities.length} activities, ${steps} steps${links.length ? `, linked to ${links.join(", ")}` : ""})`;
    const ifMatch = typeof row.modifiedAt === "string" ? { ifMatch: row.modifiedAt } : {};
    if (input.force)
      return {
        item, state: row,
        line: `force-delete ${what} together with all its test runs and results; cannot be undone`,
        run: async () => {
          await needing("testcases.force-delete", () =>
            writer.post(`${path}/api.v1.ExternalTestCaseServiceAPI.forceDeletionIncludingTestRunsAndResults`, {}, ifMatch),
          );
          return goneNote(`${name} with its runs and results`, () => readRow(calm, path));
        },
      };
    return {
      item, state: row,
      line: `delete ${what}; cannot be undone. Cloud ALM refuses when the test case has test runs (then force: true deletes them too)`,
      run: async () => {
        try {
          await needing("testcases.delete", () => writer.delete(path, ifMatch));
        } catch (error) {
          if (error instanceof CloudAlmError && error.code === "bad_request")
            throw new CloudAlmError("bad_request", `${error.reason}. If it has test runs, force: true deletes them with it`, error.status);
          throw error;
        }
        return goneNote(name, () => readRow(calm, path));
      },
    };
  }
  if (item.kind === "document") {
    const path = `${PATHS.documents}/${item.id}`;
    const d = item.document;
    const links = d.taskIds.length + d.testCaseIds.length + d.processIds.length;
    return {
      item,
      line: `delete ${name} (${documentType(d.documentTypeCode)}${links ? `, with its ${links} links` : ""}); cannot be undone`,
      run: async () => {
        await needing("documents.delete", () => writer.delete(path));
        return goneNote(name, () => readRow(calm, path, { $select: "uuid" }));
      },
    };
  }
  throw new CloudAlmError("bad_request", `${name} cannot be deleted through the API`);
}

// ---- calm_comment ----------------------------------------------------------

export async function comment(
  calm: CloudAlm,
  writer: CloudAlmWriter,
  input: { task: string; text: string; projectId?: string; dryRun?: boolean },
  o: WriteOptions,
) {
  const snap = await snapshot(calm, input.projectId, o);
  const [task] = await tasksByRef(snap, [input.task]);
  if (!task) throw new CloudAlmError("not_found", `${input.task} not found`);
  const text = input.text.trim();
  if (!text) throw new CloudAlmError("bad_request", "the comment is empty");
  o.reviewPlan?.({ project: snap.project.id, task: task.id, label: label(task), title: task.title, text });
  if (dry(o, input.dryRun)) {
    const shown = clipped(text, 4000);
    const change: Change = {
      kind: "update",
      project: { id: snap.project.id, name: snap.project.name },
      items: [{ id: task.displayId, type: typeLabel(task.type), title: task.title, op: "update", fields: [{ field: "New comment", after: text }] }],
    };
    return { text: `${dryNote(o)} Would add to ${label(task)} the comment:\n${shown}`, data: { change } };
  }
  const created = (await needing("tasks.write", () =>
    writer.post(`${PATHS.tasks}/${task.id}/comments`, { text: textToHtml(text) }),
  )) as { id?: string } | null;
  return `Added a comment to ${label(task)}${created?.id ? ` [${created.id}]` : ""}.`;
}

// ---- calm_create_feature ---------------------------------------------------

export async function createFeature(
  calm: CloudAlm,
  writer: CloudAlmWriter,
  input: { title: string; description?: string; status?: string; priority?: number; tasks?: string[]; projectId?: string; dryRun?: boolean },
  o: WriteOptions,
) {
  const snap = await snapshot(calm, input.projectId, o);
  const features = await snap.features();
  requireComplete(snap, "features");
  const title = input.title.trim();
  const duplicate = features.find((f) => (f.title ?? "").trim().toLowerCase() === title.toLowerCase());
  if (duplicate)
    throw new CloudAlmError("bad_request", `a feature with this title exists: ${duplicate.displayId} (${featureStatus(duplicate.statusCode)}); features cannot be deleted, so no duplicate is created`);
  const tasks = await tasksByRef(snap, input.tasks ?? []);
  const statusCode = input.status ? featureCode(input.status) : "CREATED";
  const body = {
    projectId: snap.project.id,
    title,
    ...(input.description ? { description: textToHtml(input.description) } : {}),
    statusCode,
    priorityCode: input.priority ?? 30,
  };
  const plan = `feature "${title}" (${featureStatus(statusCode)}, priority ${priorityText(body.priorityCode)})${tasks.length ? ` linked to ${tasks.map(label).join("; ")}` : ""}`;
  // A task another feature already delivers: worth a look, since features cannot be deleted.
  const already = tasks.flatMap((t) => features.filter((f) => f.taskIds.includes(t.id)).map((f) => `${t.displayId} is delivered by ${f.displayId} "${short(f.title, 60)}"`));
  const similar = similarTitles(title, features.map((f) => ({ id: f.displayId, title: f.title })));
  const notes = [
    "features cannot be deleted through the Cloud ALM API",
    ...(already.length ? [`${already.join("; ")}: check this is not the same delivery`] : []),
    ...(similar.length ? [`similar features exist: ${similar.join("; ")}`] : []),
  ];
  o.reviewPlan?.({ body, tasks: tasks.map(t => t.id), plan, notes });
  if (dry(o, input.dryRun)) {
    const description = input.description?.trim();
    const change: Change = {
      kind: "create",
      project: { id: snap.project.id, name: snap.project.name },
      items: [{
        type: "feature", title, op: "create",
        fields: [
          { field: "Status", after: capital(featureStatus(statusCode)) },
          { field: "Priority", after: capital(priorityText(body.priorityCode).replace(/^\d+ /, "")) },
          ...(tasks.length ? [{ field: "Delivers", after: tasks.map((t) => capital(`${typeLabel(t.type)} "${short(t.title, 70)}"`)).join("\n") }] : []),
          ...(description ? [{ field: "Description", after: description }] : []),
        ],
      }],
      warnings: [
        "A feature cannot be deleted once it is created",
        ...(already.length ? ["A linked item is already delivered by another feature: check this is not the same delivery"] : []),
        ...(similar.length ? ["Features with a similar title exist"] : []),
      ],
    };
    return { text: `${dryNote(o)} Would create ${plan}.\nNote: ${notes.join("; ")}.`, data: { change } };
  }
  const created = (await needing("features.write", () => writer.post(PATHS.features, body))) as { uuid?: string; displayId?: string } | null;
  const id = str(created?.uuid);
  if (!id) return missingCreatedId(`feature "${title}"`);
  const { linked, outcomes } = await linkCreatedRecord(tasks, task =>
    needing("tasks.write", () => writer.post(`${PATHS.tasks}/${task.id}/featureAssignments`, { featureId: id })));
  const back = await afterWrite("reading it back", () => readRow(calm, `${PATHS.features}/${id}`));
  const stored = typeof back === "string" ? back : `${featureStatus(str(back.statusCode))}, priority ${priorityText(back.priorityCode)}`;
  const issues = outcomes.filter(row => row.status !== "written");
  const text = [
    `Created ${str(created?.displayId) ?? ""} feature "${title}" [${id}]: ${stored}${linked.length ? `; linked to ${linked.join(", ")}` : ""}.`,
    ...issues.map(row => `${row.item}: ${row.status} (${row.detail})`),
  ]
    .filter(Boolean)
    .join("\n");
  outcomes.unshift({ item: created?.displayId ?? id, status: "written", detail: "Created." });
  if (typeof back === "string") outcomes.push({ item: "Read back", status: "unconfirmed", detail: back });
  return writeResult(text, outcomes);
}

// ---- calm_create_document --------------------------------------------------

/** Document types of Cloud ALM (`calm-documents/v1/DocumentTypes`). */
const DOCUMENT_TYPES: Record<string, string> = {
  BP: "Business Process Document",
  CG: "Configuration Guide",
  EU: "End-User Documentation",
  FS: "Fact Sheet",
  FU: "Functional Specification",
  IS: "Interface Specification",
  JD: "Job Documentation",
  NA: "Default",
  NT: "Note",
  PJ: "Project Documentation",
  SD: "Solution Design Document",
  TD: "Technical Design Document",
  TE: "Test Document",
  TR: "Training Material",
};
export const DOCUMENT_TYPE_HELP = Object.entries(DOCUMENT_TYPES)
  .map(([c, n]) => `${c} ${n}`)
  .join(", ");
const DOCUMENT_STATUS: Record<string, number> = { "in progress": 10, "in review": 20, released: 30 };
const DOCUMENT_STATUS_NAME: Record<number, string> = { 10: "in progress", 20: "in review", 30: "released" };

function documentTypeCode(wanted: string): string {
  const w = wanted.trim();
  const code = w.toUpperCase();
  if (DOCUMENT_TYPES[code]) return code;
  const byName = Object.entries(DOCUMENT_TYPES).find(([, n]) => n.toLowerCase() === w.toLowerCase());
  if (byName) return byName[0];
  throw new CloudAlmError("bad_request", `no document type "${wanted}"; Cloud ALM has ${DOCUMENT_TYPE_HELP}`);
}

export async function createDocument(
  calm: CloudAlm,
  writer: CloudAlmWriter,
  input: { title: string; content: string; type?: string; status?: string; priority?: number; tasks?: string[]; projectId?: string; dryRun?: boolean },
  o: WriteOptions,
) {
  const snap = await snapshot(calm, input.projectId, o);
  const documents = await snap.documents();
  requireComplete(snap, "documents");
  const title = input.title.trim();
  const duplicate = documents.find((d) => (d.title ?? "").trim().toLowerCase() === title.toLowerCase());
  if (duplicate) throw new CloudAlmError("bad_request", `a document with this title exists: ${duplicate.displayId}; no duplicate is created`);
  const tasks: TaskSummary[] = await tasksByRef(snap, input.tasks ?? []);
  const typeCode = input.type ? documentTypeCode(input.type) : undefined;
  const status = input.status ? DOCUMENT_STATUS[words(input.status)] : 10;
  if (status === undefined) throw new CloudAlmError("bad_request", `a document has no status "${input.status}"; it takes in progress, in review, released`);
  const content = textToHtml(input.content);
  const body = {
    projectId: snap.project.id,
    title,
    content,
    ...(typeCode ? { documentTypeCode: typeCode } : {}),
    statusCode: status,
    priorityCode: input.priority ?? 30,
    ...(tasks.length ? { toTaskAssignments: tasks.map((t) => ({ id: t.id })) } : {}),
  };
  const plan = `document "${title}" (${typeCode ? DOCUMENT_TYPES[typeCode] : "default type"}, ${DOCUMENT_STATUS_NAME[status]}, priority ${priorityText(body.priorityCode)}, ${input.content.trim().length} characters of content: "${short(input.content, 120)}")${tasks.length ? ` linked to ${tasks.map(label).join("; ")}` : ""}`;
  o.reviewPlan?.({ body, plan });
  if (dry(o, input.dryRun)) {
    const text = input.content.trim();
    const change: Change = {
      kind: "create",
      project: { id: snap.project.id, name: snap.project.name },
      items: [{
        type: "document", title, op: "create",
        fields: [
          { field: "Type", after: typeCode ? capital(DOCUMENT_TYPES[typeCode] ?? typeCode) : "Default type" },
          { field: "Status", after: capital(DOCUMENT_STATUS_NAME[status] ?? String(status)) },
          { field: "Priority", after: capital(priorityText(body.priorityCode).replace(/^\d+ /, "")) },
          ...(tasks.length ? [{ field: "Linked to", after: tasks.map((t) => capital(`${typeLabel(t.type)} "${short(t.title, 70)}"`)).join("\n") }] : []),
          { field: "Content", after: text },
        ],
      }],
      warnings: ["After it is created, a document's title, content, status, priority and type cannot be changed from here"],
    };
    return { text: `${dryNote(o)} Would create ${plan}.\nNote: after create, Cloud ALM's API cannot change a document's title, content, status, priority or type; deleting it needs calm-api.documents.delete.`, data: { change } };
  }
  const created = (await needing("documents.write", () => writer.post(PATHS.documents, body))) as { uuid?: string; displayId?: string } | null;
  const id = str(created?.uuid);
  if (!id) return missingCreatedId(`document "${title}"`);
  const back = await afterWrite("reading it back", () => readRow(calm, `${PATHS.documents}/${id}`, { $expand: "toTaskAssignments" }));
  const stored =
    typeof back === "string"
      ? back
      : `${documentType(str(back.documentTypeCode))}, ${DOCUMENT_STATUS_NAME[num(back.statusCode) ?? 0] ?? "?"}, linked to ${Array.isArray(back.toTaskAssignments) ? back.toTaskAssignments.length : 0} tasks`;
  const text = `Created ${str(created?.displayId) ?? ""} document "${title}" [${id}]: ${stored}.`;
  const outcomes: WriteItemOutcome[] = [{ item: created?.displayId ?? id, status: "written", detail: "Document created." }];
  if (typeof back === "string") outcomes.push({ item: "Read back", status: "unconfirmed", detail: back });
  else if (tasks.length) {
    const assignments = Array.isArray(back.toTaskAssignments) ? back.toTaskAssignments : [];
    for (const task of tasks) {
      if (!assignments.some(row => row && typeof row === "object" && str(row.id)?.toLowerCase() === task.id.toLowerCase()))
        outcomes.push({ item: `Link to ${task.displayId ?? task.id}`, status: "unconfirmed", detail: "The requested link was missing from the read-back." });
    }
  }
  return writeResult(text, outcomes);
}
