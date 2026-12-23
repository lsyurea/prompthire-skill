import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildCoverNote,
  canonicalJobUrl,
  checkWebhookTarget,
  detectAtsBoard,
  dispatchApplication,
  extractApplicationEmail,
  extractSalaryFromText,
  fetchBoardJobs,
  isPrivateAddress,
  isSafeWebhookUrl,
  matchAndScoreJob,
  sanitizeUntrustedText,
  signWebhookPayload,
  validateConfig,
} from "../scripts/prompthire.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("../scripts/prompthire.mjs", import.meta.url));

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "prompthire-skill-test-"));
}

test("detectAtsBoard recognizes all supported ATS URLs and rejects unsafe explicit hosts", () => {
  assert.deepEqual(
    detectAtsBoard({ name: "Stripe", url: "https://boards.greenhouse.io/stripe" }).company,
    { name: "Stripe", ats: "greenhouse", boardToken: "stripe", url: "https://boards.greenhouse.io/stripe" },
  );
  assert.equal(detectAtsBoard({ name: "Acme", url: "https://job-boards.eu.greenhouse.io/acme" }).company.ats, "greenhouse");
  assert.equal(detectAtsBoard({ name: "EmbedCo", url: "https://boards.greenhouse.io/embed/job_board?for=embedco" }).company.boardToken, "embedco");
  assert.equal(detectAtsBoard({ name: "OpenAI", url: "https://jobs.ashbyhq.com/openai" }).company.ats, "ashby");
  assert.equal(detectAtsBoard({ name: "Palantir", url: "https://jobs.lever.co/palantir" }).company.ats, "lever");
  assert.equal(detectAtsBoard({ name: "Grab", url: "https://jobs.smartrecruiters.com/Grab" }).company.ats, "smartrecruiters");
  assert.deepEqual(
    detectAtsBoard({ name: "NVIDIA", url: "https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite" }).company.workday,
    { host: "nvidia.wd5.myworkdayjobs.com", tenant: "nvidia", site: "NVIDIAExternalCareerSite" },
  );
  assert.deepEqual(
    detectAtsBoard({ name: "JPM", url: "https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/requisitions" }).company.oracleHcm,
    { host: "jpmc.fa.oraclecloud.com", siteNumber: "CX_1001" },
  );
  assert.equal(detectAtsBoard({ name: "Custom", url: "https://careers.example.com/jobs" }).company.ats, "portal_only");
  assert.equal(detectAtsBoard({ name: "BadWD", ats: "workday", workday: { host: "169.254.169.254", tenant: "x", site: "y" } }).ok, false);
  assert.equal(detectAtsBoard({ name: "BadOH", ats: "oracle_hcm", oracleHcm: { host: "localhost", siteNumber: "CX_1" } }).ok, false);
});

test("validateConfig enforces defaults, detects raw secrets, and accepts PromptHire numeric minSalary", () => {
  const dir = makeTempDir();
  try {
    const resumeFile = join(dir, "resume.txt");
    writeFileSync(resumeFile, "Senior Software Engineer TypeScript Python Distributed Systems", "utf8");
    const valid = validateConfig({
      candidate: { fullName: "Alex Tan", email: "alex@example.com", resumePath: "./resume.txt" },
      filters: {
        companies: [{ name: "Stripe", url: "https://boards.greenhouse.io/stripe" }],
        jobTitles: ["SWE"],
        locations: ["SG"],
        minSalary: 10000,
      },
    }, { configDir: dir });
    assert.equal(valid.ok, true);
    assert.equal(valid.normalized.apply.allowAutoApply, false);
    assert.equal(valid.normalized.apply.mode, "draft_queue");
    assert.deepEqual(valid.normalized.filters.jobTitles, ["Software Engineer"]);
    assert.deepEqual(valid.normalized.filters.locations, ["Singapore"]);
    assert.equal(valid.normalized.filters.minSalary.currency, "SGD");

    const bad = validateConfig({
      candidate: { email: "not-an-email" },
      filters: { companies: [], jobTitles: [] },
      apply: { resendApiKeyEnv: "re_1234567890abcdef", webhookUrl: "http://127.0.0.1:8080/hook" },
    }, { configDir: dir });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.includes("raw secret")));
    assert.ok(bad.errors.some((e) => e.includes("public https://")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canonicalJobUrl strips tracking params while preserving gh_jid", () => {
  const a = canonicalJobUrl("https://Stripe.com/jobs/listing/swe/123?utm_source=x&gh_jid=123&gh_src=abc#apply");
  const b = canonicalJobUrl("https://stripe.com/jobs/listing/swe/123/?gh_jid=123");
  assert.equal(a, b);
  assert.ok(a.includes("gh_jid=123"));
  assert.equal(canonicalJobUrl("javascript:alert(1)"), "");
});

test("extractSalaryFromText handles ranges, k-suffixes, and currencies", () => {
  const usd = extractSalaryFromText("Base compensation: $180k - $220k per year.", { location: "San Francisco" });
  assert.equal(usd.currency, "USD");
  assert.equal(usd.period, "yearly");
  assert.equal(usd.min, 180000);
  assert.equal(usd.max, 220000);

  const sgd = extractSalaryFromText("Salary: SGD 10,000 - 14,000/month", { location: "Singapore" });
  assert.equal(sgd.currency, "SGD");
  assert.equal(sgd.period, "monthly");
  assert.equal(sgd.monthlySgdMin, 10000);
  assert.equal(sgd.monthlySgdMax, 14000);
});

test("extractApplicationEmail picks hiring inboxes and rejects non-application contacts", () => {
  assert.equal(
    extractApplicationEmail("For accommodations email accommodations@acme.com. Privacy: privacy@acme.com. Apply at careers@acme.com!"),
    "careers@acme.com",
  );
  assert.equal(
    extractApplicationEmail("If you need disability accommodation during the interview, contact jane@acme.com."),
    undefined,
  );
  assert.equal(extractApplicationEmail("Send nothing to no-reply@acme.com."), undefined);
});

test("SSRF guards block private IPs, metadata hosts, and private DNS answers", async () => {
  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("169.254.169.254"), true);
  assert.equal(isPrivateAddress("10.0.0.1"), true);
  assert.equal(isPrivateAddress("::1"), true);
  assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddress("93.184.216.34"), false);

  assert.equal(isSafeWebhookUrl("http://hooks.example.com/apply"), false);
  assert.equal(isSafeWebhookUrl("https://metadata.google.internal/computeMetadata/v1"), false);
  assert.equal(isSafeWebhookUrl("https://user:pass@hooks.example.com/apply"), false);
  assert.equal(isSafeWebhookUrl("https://hooks.example.com/apply"), true);

  const blocked = await checkWebhookTarget("https://evil.example.com/hook", async () => ["169.254.169.254"]);
  assert.equal(blocked.ok, false);
  const allowed = await checkWebhookTarget("https://hooks.example.com/hook", async () => ["93.184.216.34"]);
  assert.equal(allowed.ok, true);
});

test("sanitizeUntrustedText strips control, zero-width, and bidi override chars", () => {
  const dirty = "Hello\u0007\u200B\u202EWorld\uFEFF\u0000!";
  assert.equal(sanitizeUntrustedText(dirty), "HelloWorld!");
});

test("fetchBoardJobs parses Greenhouse, Ashby, and Lever payloads", async () => {
  const mockFetch = async (url) => {
    if (String(url).includes("greenhouse.io")) {
      return new Response(JSON.stringify({
        jobs: [{
          title: "Senior Software Engineer",
          absolute_url: "https://boards.greenhouse.io/acme/jobs/1?gh_src=test",
          location: { name: "Singapore" },
          updated_at: "2026-12-20T00:00:00Z",
          content: "<p>Build distributed TypeScript services. Send CV to hiring@acme.io</p>",
          pay_input_ranges: [{ min_cents: 15000000, max_cents: 18000000, currency_type: "SGD" }],
        }],
      }), { status: 200 });
    }
    if (String(url).includes("ashbyhq.com")) {
      return new Response(JSON.stringify({
        jobs: [{
          id: "abc",
          title: "Machine Learning Engineer",
          location: "Remote",
          isRemote: true,
          isListed: true,
          jobUrl: "https://jobs.ashbyhq.com/ai/abc",
          publishedAt: "2026-12-21T00:00:00Z",
          descriptionPlain: "Train LLMs in Python and PyTorch.",
          compensation: {
            compensationTiers: [{
              components: [{ compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 200000, maxValue: 250000 }],
            }],
          },
        }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify([{
      text: "Staff Backend Engineer",
      hostedUrl: "https://jobs.lever.co/co/xyz",
      createdAt: Date.parse("2026-12-22T00:00:00Z"),
      workplaceType: "hybrid",
      descriptionPlain: "Go and Postgres systems.",
      categories: { location: "Singapore" },
      salaryRange: { min: 14000, max: 18000, currency: "SGD", interval: "per-month-salary" },
    }]), { status: 200 });
  };

  const gh = await fetchBoardJobs({ name: "Acme", ats: "greenhouse", boardToken: "acme" }, { fetchImpl: mockFetch });
  assert.equal(gh.length, 1);
  assert.equal(gh[0].contactEmail, "hiring@acme.io");
  assert.equal(gh[0].salary.currency, "SGD");
  assert.equal(gh[0].canonicalUrl, "https://boards.greenhouse.io/acme/jobs/1");

  const ash = await fetchBoardJobs({ name: "AI", ats: "ashby", boardToken: "ai" }, { fetchImpl: mockFetch });
  assert.equal(ash.length, 1);
  assert.equal(ash[0].salary.currency, "USD");
  assert.equal(ash[0].location, "Remote");

  const lev = await fetchBoardJobs({ name: "Co", ats: "lever", boardToken: "co", url: "https://jobs.lever.co/co" }, { fetchImpl: mockFetch });
  assert.equal(lev.length, 1);
  assert.equal(lev[0].salary.period, "monthly");
  assert.ok(lev[0].location.includes("Hybrid"));
});

test("matchAndScoreJob filters by salary, location, title, exclude, and scores resume overlap", () => {
  const filters = {
    jobTitles: ["Software Engineer"],
    locations: ["Singapore"],
    workplaces: [],
    experienceLevels: ["any"],
    minSalary: { monthlySgdMin: 10000, monthlySgdMax: 10000 },
    includeUnlistedSalary: false,
    keywords: [],
    exclude: ["Intern"],
    maxAgeDays: 30,
  };
  const now = new Date("2026-12-23T00:00:00Z");
  const matched = matchAndScoreJob({
    title: "Senior Software Engineer",
    company: "Acme",
    location: "Singapore",
    snippet: "TypeScript Go Kubernetes distributed systems",
    postedAt: "2026-12-20T00:00:00Z",
    salary: { min: 12000, max: 16000, currency: "SGD", period: "monthly", monthlySgdMin: 12000, monthlySgdMax: 16000 },
  }, filters, "TypeScript Go Kubernetes engineer", now);
  assert.ok(matched && matched.score >= 70);
  assert.ok(matched.matchedTerms.includes("typescript"));

  assert.equal(matchAndScoreJob({
    title: "Software Engineer Intern",
    company: "Acme",
    location: "Singapore",
    snippet: "",
    salary: { min: 12000, max: 16000, currency: "SGD", period: "monthly", monthlySgdMin: 12000, monthlySgdMax: 16000 },
  }, filters, "", now), null);

  assert.equal(matchAndScoreJob({
    title: "Software Engineer",
    company: "Acme",
    location: "Singapore",
    snippet: "No salary listed",
  }, filters, "", now), null);
});

test("dispatchApplication signs webhooks with HMAC-SHA256, uses redirect:error, and handles Resend safely", async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response("{}", { status: 200 });
  };
  const job = {
    title: "Software Engineer",
    company: "Acme",
    location: "Singapore",
    url: "https://boards.greenhouse.io/acme/jobs/1",
    canonicalUrl: "https://boards.greenhouse.io/acme/jobs/1",
    source: "boards.greenhouse.io",
    snippet: "Apply via careers@acme.io",
    contactEmail: "careers@acme.io",
    matchedTerms: ["typescript"],
  };
  const candidate = { fullName: "Alex Tan", email: "alex@example.com", phone: "", linkedinUrl: "", portfolioUrl: "", workAuthorization: "SG Citizen" };
  const coverNote = buildCoverNote(candidate, job);

  const whRes = await dispatchApplication({
    config: {
      candidate,
      apply: { mode: "webhook", webhookUrlEnv: "HOOK", webhookSecretEnv: "SECRET", webhookUrl: "" },
    },
    job,
    resumeFile: { fileName: "resume.txt", mimeType: "text/plain", sizeBytes: 5, text: "hello", base64: "aGVsbG8=" },
    coverNote,
    env: { HOOK: "https://hooks.example.com/apply", SECRET: "topsecret" },
    fetchImpl: mockFetch,
    resolveHost: async () => ["93.184.216.34"],
  });
  assert.equal(whRes.status, "submitted_webhook");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers["x-prompthire-signature"], signWebhookPayload(calls[0].init.body, "topsecret"));

  const blockedWh = await dispatchApplication({
    config: { candidate, apply: { mode: "webhook", webhookUrlEnv: "HOOK", webhookSecretEnv: "SECRET", webhookUrl: "" } },
    job,
    resumeFile: null,
    coverNote,
    env: { HOOK: "https://127.0.0.1/apply" },
    fetchImpl: mockFetch,
    resolveHost: async () => ["127.0.0.1"],
  });
  assert.equal(blockedWh.status, "ready_to_submit");

  const emailRes = await dispatchApplication({
    config: { candidate, apply: { mode: "email", resendApiKeyEnv: "RK", resendFromEmailEnv: "RF" } },
    job,
    resumeFile: { fileName: "resume.txt", mimeType: "text/plain", sizeBytes: 5, text: "hello", base64: "aGVsbG8=" },
    coverNote,
    env: { RK: "test-key", RF: "me@verified.example" },
    fetchImpl: mockFetch,
  });
  assert.equal(emailRes.status, "submitted_email");
  assert.equal(emailRes.recipientEmail, "careers@acme.io");
  assert.equal(calls[1].url, "https://api.resend.com/emails");
});

test("fetchBoardJobs parses Workday, SmartRecruiters, and Oracle HCM payloads", async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("myworkdayjobs.com")) {
      return new Response(JSON.stringify({
        total: 1,
        jobPostings: [{
          title: "Senior Systems Engineer",
          externalPath: "/job/Singapore/Senior-Systems-Engineer_R123",
          locationsText: "Singapore",
          postedOn: "Posted 2 Days Ago",
          bulletFields: ["Remote eligible", "R123"],
        }],
      }), { status: 200 });
    }
    if (u.includes("smartrecruiters.com")) {
      return new Response(JSON.stringify({
        totalFound: 1,
        content: [{
          id: "sr-42",
          name: "Backend Software Engineer",
          releasedDate: "2026-12-20T00:00:00Z",
          location: { city: "Singapore", country: "sg", remote: false },
          department: { label: "Engineering" },
        }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      items: [{
        requisitionList: [{
          Id: "9001",
          Title: "Software Engineer",
          PostedDate: "2026-12-21T00:00:00Z",
          PrimaryLocation: "Singapore",
          WorkplaceType: "Remote",
          ShortDescriptionStr: "Build banking APIs.",
        }],
      }],
    }), { status: 200 });
  };

  const now = new Date("2026-12-23T00:00:00Z");
  const wd = await fetchBoardJobs({
    name: "NVIDIA",
    ats: "workday",
    workday: { host: "nvidia.wd5.myworkdayjobs.com", tenant: "nvidia", site: "NVIDIAExternalCareerSite" },
  }, { fetchImpl: mockFetch, now });
  assert.equal(wd.length, 1);
  assert.ok(wd[0].location.includes("Remote"));
  assert.equal(wd[0].postedAt, "2026-12-21T00:00:00.000Z");

  const sr = await fetchBoardJobs({ name: "Grab", ats: "smartrecruiters", boardToken: "Grab" }, { fetchImpl: mockFetch, now });
  assert.equal(sr.length, 1);
  assert.equal(sr[0].location, "Singapore");

  const oh = await fetchBoardJobs({
    name: "JPM",
    ats: "oracle_hcm",
    oracleHcm: { host: "jpmc.fa.oraclecloud.com", siteNumber: "CX_1001" },
  }, { fetchImpl: mockFetch, now });
  assert.equal(oh.length, 1);
  assert.equal(oh[0].location, "Singapore (Remote)");
});

test("CLI init, validate, status, and print-schedule work end-to-end", () => {
  const dir = makeTempDir();
  const cfgPath = join(dir, "config.json");
  try {
    const initOut = execFileSync(process.execPath, [SCRIPT_PATH, "init", "--config", cfgPath, "--json"], { encoding: "utf8" });
    assert.equal(JSON.parse(initOut).created, cfgPath);

    const valOut = execFileSync(process.execPath, [SCRIPT_PATH, "validate", "--config", cfgPath, "--json"], { encoding: "utf8" });
    assert.equal(JSON.parse(valOut).ok, true);

    const statusOut = execFileSync(process.execPath, [SCRIPT_PATH, "status", "--config", cfgPath, "--json"], { encoding: "utf8" });
    assert.equal(JSON.parse(statusOut).sentToday, 0);

    const schedOut = execFileSync(process.execPath, [SCRIPT_PATH, "print-schedule", "--config", cfgPath, "--json"], { encoding: "utf8" });
    assert.ok(JSON.parse(schedOut).cron.includes("--queue"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
