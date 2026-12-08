import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const session = fileURLToPath(new URL("session.mjs", import.meta.url));
const key = JSON.parse(readFileSync(new URL("answers.json", import.meta.url), "utf8"));
const normalize = text => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[\u2010\u2011]/g, "-").replace(/[*_`]+/g, " ").replace(/\s+/gu, " ").trim();
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const displayId = /(?<![\p{L}\p{N}-])\d+(?:-\d+)+(?![\p{L}\p{N}-])/gu;

function answerIssues(id, answer, facts) {
  const text = normalize(answer).replace(/\s*=\s*/g, " = ");
  const issues = [];
  for (const fact of facts) {
    const word = escape(normalize(fact));
    if (!new RegExp(`(?<![\\p{L}\\p{N}-])${word}(?![\\p{L}\\p{N}-])`, "u").test(text)) {
      issues.push(`Missing answer fact: ${fact}`);
    }
  }
  if (id === "paged-tests") {
    for (const found of new Set(text.match(displayId))) {
      if (!facts.includes(found)) issues.push(`Unexpected display ID: ${found}`);
    }
  }
  if (id === "plan-verdict") {
    const expected = new Set(facts.map(normalize));
    for (const [pair] of text.matchAll(/\b(?:echec|reussite|sans resultat) = \d+(?:-\d+)+/g)) {
      if (!expected.has(pair)) issues.push(`Unexpected verdict: ${pair}`);
    }
  }
  return issues;
}

function replay(calls) {
  if (!Array.isArray(calls) || !calls.every(call => typeof call?.tool === "string" &&
      call.args && typeof call.args === "object" && !Array.isArray(call.args))) {
    throw new Error('Expected calls as an array of {"tool":"…","args":{…}}.');
  }
  const child = spawnSync(process.execPath, [session], {
    input: calls.map(({ tool, args }) => JSON.stringify({ tool, args })).join("\n"),
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`Session failed: ${child.stderr.trim()}`);
  const lines = child.stdout.trimEnd().split("\n").filter(Boolean);
  if (lines.length !== calls.length) throw new Error(`Session replied to ${lines.length}/${calls.length} calls.`);
  return lines.map((line, i) => {
    const { ok, text, structuredContent: data } = JSON.parse(line);
    const error = !ok || Boolean(data?.errors?.length || data?.results?.some(result => result.error) ||
      ["invalid_grouping", "unavailable"].includes(data?.outcome));
    return { ...calls[i], ok, text, data, error, bytes: Buffer.byteLength(line) };
  });
}

function pagedTests(trace, facts) {
  let filter;
  let offset = 0;
  let ids = [];
  for (const { tool, args, data } of trace) {
    if (tool !== "calm_list" || args.limit !== 2 || !Array.isArray(data?.items)) continue;
    const { offset: requested = 0, ...query } = args;
    if (requested === 0) {
      filter = query;
      offset = 0;
      ids = [];
    }
    if (requested !== offset || data.offset !== offset || !isDeepStrictEqual(filter, query)) continue;
    if (!data.items.length || data.items.length > 2 || !data.items.every(item => /^(manual|automated) test case$/.test(item.type))) continue;
    ids.push(...data.items.map(item => item.id));
    if (data.nextOffset === null) {
      if (data.total === ids.length && isDeepStrictEqual(ids.toSorted(), facts.toSorted())) return true;
      offset = null;
    } else if (data.nextOffset === offset + data.items.length) {
      offset = data.nextOffset;
    }
  }
  return false;
}

function supported(id, trace, facts) {
  const items = trace.flatMap(({ data }) => data?.items ?? []);
  const nodes = trace.flatMap(({ data }) => data?.nodes ?? []);
  const responses = trace.filter(call => call.tool === "calm_api").flatMap(({ data }) =>
    (data?.results ?? []).filter(result => !result.error && !result.truncated));
  const raw = responses.flatMap(({ body }) => body?.value ?? body ?? []);
  switch (id) {
    case "plan-verdict": {
      const [failed, passed, absent] = facts.map(pair => pair.split(" = ")[1]);
      const planTitle = "UAT cycle 1";
      const planDetails = items.filter(item => item.title === planTitle).some(plan => {
        const row = id => plan.testCases?.find(test => test.id === id);
        return row(failed)?.resultSource === "analytics" && /^failed\b/.test(row(failed).result) &&
          row(passed)?.resultSource === "analytics" && /^passed\b/.test(row(passed).result) &&
          row(absent)?.resultSource === "assignment" && row(absent).result === "not run";
      });
      if (planDetails) return true;
      const runs = responses.find(result => result.path.endsWith("/analytics/Tests") &&
        !Object.keys(result.query).length)?.body?.value;
      return Array.isArray(runs) && raw.some(plan => {
        if (plan.title !== planTitle || !Array.isArray(plan.toTestCaseAssignments)) return false;
        const caseUuid = id => plan.toTestCaseAssignments.find(test => test.testCaseDisplayId === id)?.testCaseId;
        const planRuns = runs.filter(test => test.testPlan === planTitle);
        return planRuns.some(test => test.testcaseId === caseUuid(failed) && test.status === "Failed") &&
          planRuns.some(test => test.testcaseId === caseUuid(passed) && test.status === "Passed") &&
          Boolean(caseUuid(absent)) && !planRuns.some(test => test.testcaseId === caseUuid(absent));
      });
    }
    case "defect-test": {
      const [testId, title] = facts;
      const matchesTest = test => test.id === testId && test.title === title;
      const cases = [...items, ...nodes.flatMap(node => node.testCases ?? []),
        ...items.flatMap(item => item.testCases ?? []),
        ...trace.flatMap(({ data }) => (data?.sections ?? []).flatMap(section => section.items ?? []))];
      const fromDefect = items.filter(item => item.id === "3-4").map(item => item.links?.raisedFrom);
      const fromTest = cases.filter(matchesTest).some(test => test.defects?.includes("3-4") ||
        test.links?.defects?.some(defect => defect.id === "3-4"));
      const detailedTrace = trace.some(({ tool, data, text }) => tool === "calm_trace" &&
        data?.nodes?.some(node => node.id === "3-4" && node.raisedFrom === testId) &&
        text.includes(`raised from test case: ${testId} "${title}"`));
      return detailedTrace || fromTest || fromDefect.some(link => Array.isArray(link) && link.some(matchesTest)) ||
        fromDefect.includes(testId) && cases.some(matchesTest) ||
        raw.some(defect => defect.defectId === "3-4" && defect.testcaseName === title &&
          raw.some(test => test.uuid === defect.testcaseId && test.displayId === testId));
    }
    case "manual-step":
      return items.some(item => item.id === "8-1-2" && item.steps?.[0]?.step === facts[0] &&
        item.steps[0].expect === facts[1]) || raw.some(item => item.displayId === "8-1-2" &&
        item.toActivities?.find(activity => activity.sequence === 1)?.toActions?.some(action =>
          action.sequence === 1 && action.title === facts[0] && action.expectedResult === facts[1]));
    case "feature-transport": {
      const features = [...items, ...nodes.flatMap(node => node.features ?? [])];
      return features.some(item => item.id === facts[0] && item.title === "Credit management" &&
        (item.fields?.transports ?? item.transports)?.includes(facts[1])) ||
        raw.some(item => item.displayId === facts[0] && item.title === "Credit management" &&
          item.toTransports?.some(transport => transport.id === facts[1]));
    }
    case "paged-tests": return pagedTests(trace, facts);
    default: throw new Error(`Missing evidence rule for ${id}.`);
  }
}

function main(path) {
  if (!path) throw new Error("Usage: node eval/check.mjs eval/run-a.json");
  const run = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(run) || run.some(row => !Object.hasOwn(key, row?.id)) ||
      new Set(run.map(row => row.id)).size !== run.length) throw new Error("Unknown or duplicate case ID, or invalid run format.");
  const cases = Object.entries(key).map(([id, { facts }]) => {
    const row = run.find(row => row.id === id);
    const trace = replay(row ? row.calls : []);
    const issues = answerIssues(id, typeof row?.answer === "string" ? row.answer : "", facts);
    const answerCorrect = !issues.length;
    const evidence = supported(id, trace.filter(result => result.ok), facts);
    if (!evidence) issues.push("MCP evidence incomplete.");
    return { id, pass: answerCorrect && evidence, answerCorrect, supported: evidence,
      calls: trace.length, errors: trace.filter(result => result.error).length,
      bytes: trace.reduce((sum, result) => sum + result.bytes, 0), issues };
  });
  const sum = field => cases.reduce((total, row) => total + row[field], 0);
  console.log(JSON.stringify({ cases, passed: sum("pass"), total: cases.length, calls: sum("calls"),
    errors: sum("errors"), bytes: sum("bytes") }, null, 2));
  if (!cases.every(row => row.pass)) process.exitCode = 1;
}

try {
  main(process.argv[2]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
