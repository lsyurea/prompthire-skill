#!/usr/bin/env node
// PromptHire Auto-Apply CLI — zero-dependency Node.js 20+ helper for configuring,
// polling public ATS boards, filtering/ranking jobs against a resume, and safely
// queuing or dispatching job applications.

import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USER_AGENT = "PromptHire-Skill/1.0";
const MAX_RESUME_BYTES = 2 * 1024 * 1024;
const FULL_BOARD_TIMEOUT_MS = 20_000;
const PAGE_TIMEOUT_MS = 10_000;
const WORKDAY_PAGE_SIZE = 20;
const WORKDAY_MAX_PAGES = 5;
const WORKDAY_PAGE_DELAY_MS = 1_500;
const SMARTRECRUITERS_PAGE_SIZE = 100;
const SMARTRECRUITERS_MAX_PAGES = 3;
const ORACLE_PAGE_SIZE = 25;
const ORACLE_MAX_PAGES = 4;
const MAX_RETRY_AFTER_MS = 15_000;
const MAX_SNIPPET_CHARS = 700;
const DAY_MS = 86_400_000;

export const VALID_STATUSES = [
  "ready_to_submit",
  "submitted_webhook",
  "submitted_email",
  "submitted_manual",
  "dismissed",
  "interviewing",
  "offer",
  "rejected",
];

export const VALID_MODES = ["draft_queue", "webhook", "email"];
export const VALID_CADENCES = ["daily", "weekdays", "weekly"];
export const VALID_WORKPLACES = ["remote", "hybrid", "onsite"];
export const VALID_EXPERIENCE_LEVELS = ["entry", "junior", "mid", "senior", "any"];
export const VALID_PERIODS = ["hourly", "daily", "monthly", "yearly"];

// Approximate SGD per 1 unit of currency, matching PromptHire lib/salary.ts.
export const APPROX_SGD_RATE = {
  SGD: 1,
  USD: 1.34,
  EUR: 1.45,
  GBP: 1.7,
  AUD: 0.88,
  NZD: 0.8,
  CAD: 0.97,
  CHF: 1.52,
  HKD: 0.172,
  MYR: 0.3,
  JPY: 0.0088,
  CNY: 0.186,
  KRW: 0.00097,
  THB: 0.039,
  IDR: 0.000085,
  PHP: 0.023,
  INR: 0.016,
  TWD: 0.042,
  VND: 0.000053,
};

const MONTHLY_MULTIPLIER = {
  hourly: (40 * 52) / 12,
  daily: (5 * 52) / 12,
  monthly: 1,
  yearly: 1 / 12,
};

const ROLE_ALIASES = {
  swe: "Software Engineer",
  sde: "Software Engineer",
  mle: "Machine Learning Engineer",
  "ml engineer": "Machine Learning Engineer",
  sre: "Site Reliability Engineer",
  ds: "Data Scientist",
  de: "Data Engineer",
  pm: "Product Manager",
  tpm: "Technical Program Manager",
  fe: "Frontend Engineer",
  be: "Backend Engineer",
  fs: "Full Stack Engineer",
};

const LOCATION_ALIASES = {
  sg: "Singapore",
  singapore: "Singapore",
  kl: "Kuala Lumpur",
  "kuala lumpur": "Kuala Lumpur",
  nyc: "New York",
  sf: "San Francisco",
  ldn: "London",
  remote: "Remote",
};

const RESUME_MIME_TYPES = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
  ".md": "text/markdown",
};

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "have", "will", "your", "our", "team",
  "role", "work", "experience", "years", "skills", "using", "strong", "ability", "build",
  "you", "are", "who", "what", "about", "into", "more", "than", "also", "been", "being",
  "jobs", "job", "all", "can", "not", "but", "they", "their", "them", "its", "has", "was",
]);

const GENERIC_ROLE_WORDS = new Set([
  "engineer", "engineering", "developer", "scientist", "analyst", "manager", "specialist",
  "lead", "staff", "principal", "senior", "junior", "associate", "intern", "architect",
]);

const EXPERIENCE_BANDS = {
  entry: [0, 2],
  junior: [1, 3],
  mid: [2, 6],
  senior: [5, 25],
};

// Non-application inbox filters, matching PromptHire lib/application-email.ts.
const IGNORED_EMAIL_LOCAL =
  /^(no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|support|privacy|legal|abuse|accommodations?|accessibility|ada|eeo|eeoc|disabilit(y|ies)|dpo|data-?protection|gdpr|compliance|security|press|media|pr|info|help|helpdesk|feedback|sales|marketing|billing|webmaster|admin)$/i;
const IGNORED_EMAIL_DOMAIN = /(example\.com|test\.com|sentry\.io|wixpress\.com)$/i;
const HIRING_EMAIL_LOCAL = /^(careers?|jobs?|hiring|recruit\w*|talent\w*|hr|people|apply|applications?|resumes?|cv)([._+-]|$)/i;
const NON_APPLICATION_CONTEXT =
  /(accommodat|disabilit|accessib|equal (employment )?opportunit|\beeo\b|data protection|personal data|privacy|gdpr)[^.!?\n]*$/i;

// Private hostnames and IPv4 ranges for SSRF defense, matching PromptHire lib/apply.ts.
const PRIVATE_HOSTNAME_PATTERNS = [/^localhost$/i, /\.localhost$/i, /\.local$/i, /\.internal$/i, /(^|\.)goog$/i];
const PRIVATE_IPV4_RANGES = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
];

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "gh_src", "ref", "referrer", "source", "lever-source", "lever-origin",
  "ashby_jid", "fbclid", "gclid", "mc_cid", "mc_eid",
]);

const RAW_SECRET_PATTERNS = [/^re_[A-Za-z0-9_]{12,}$/, /^sk-[A-Za-z0-9_-]{16,}$/, /^gh[pousr]_[A-Za-z0-9]{20,}$/];

const DEFAULT_CONFIG_DIR = () => process.env.PROMPTHIRE_HOME || join(homedir(), ".config", "prompthire");
const DEFAULT_CONFIG_PATH = () => process.env.PROMPTHIRE_CONFIG || join(DEFAULT_CONFIG_DIR(), "config.json");

export function sanitizeUntrustedText(value, maxLen = 2000) {
  if (typeof value !== "string") return "";
  return value
    // Strip ASCII control characters (except tab/newline), zero-width chars, and Unicode bidi overrides.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, maxLen);
}

function collapseWhitespace(value) {
  return sanitizeUntrustedText(value, 100_000).replace(/\s+/g, " ").trim();
}

export function decodeHtmlEntities(input) {
  if (typeof input !== "string") return "";
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number.parseInt(num, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

export function htmlToText(html) {
  if (typeof html !== "string" || !html) return "";
  const stripped = decodeHtmlEntities(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return collapseWhitespace(decodeHtmlEntities(stripped));
}

export function canonicalJobUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase();
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith("utm_")) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    const cleanedPath = parsed.pathname.replace(/\/+$/, "") || "/";
    parsed.pathname = cleanedPath;
    return parsed.toString();
  } catch {
    return "";
  }
}

export function extractApplicationEmail(text) {
  if (typeof text !== "string" || !text) return undefined;
  let fallback;
  for (const match of text.matchAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi)) {
    const lower = match[0].toLowerCase();
    const [local, domain] = lower.split("@");
    if (!local || !domain) continue;
    if (IGNORED_EMAIL_LOCAL.test(local) || IGNORED_EMAIL_DOMAIN.test(domain)) continue;
    if (/\.(png|jpe?g|gif|svg|webp)$/i.test(domain)) continue;
    const before = text.slice(Math.max(0, (match.index ?? 0) - 160), match.index ?? 0);
    if (NON_APPLICATION_CONTEXT.test(before)) continue;
    if (HIRING_EMAIL_LOCAL.test(local)) return lower;
    fallback ??= lower;
  }
  return fallback;
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
}

function isPrivateIpv4(ip) {
  const value = ipv4ToInt(ip);
  return PRIVATE_IPV4_RANGES.some(([base, prefix]) => {
    const mask = (~0 << (32 - prefix)) >>> 0;
    return ((value & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
  });
}

function embeddedIpv4(high, low) {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function ipv6Groups(ip) {
  let text = ip.toLowerCase();
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[1]);
    text = `${text.slice(0, -dotted[1].length)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...tail].map((part) =>
    /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : Number.NaN,
  );
  return groups.length === 8 && groups.every((group) => !Number.isNaN(group)) ? groups : null;
}

function isPrivateIpv6(ip) {
  const groups = ipv6Groups(ip);
  if (!groups) return true;
  const [first, second] = groups;
  if (groups.slice(0, 6).every((g) => g === 0)) {
    return groups[6] === 0 ? groups[7] <= 1 : isPrivateIpv4(embeddedIpv4(groups[6], groups[7]));
  }
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return isPrivateIpv4(embeddedIpv4(groups[6], groups[7]));
  }
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00 ||
    (first === 0x64 && second === 0xff9b) ||
    first === 0x2002
  );
}

export function isPrivateAddress(address) {
  const ip = String(address || "").replace(/^\[|\]$/g, "").split("%")[0];
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true;
}

export function isSafeWebhookUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (isIP(host.replace(/^\[|\]$/g, ""))) return !isPrivateAddress(host);
  if (!host.includes(".")) return false;
  return !PRIVATE_HOSTNAME_PATTERNS.some((pattern) => pattern.test(host));
}

const defaultResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export async function checkWebhookTarget(raw, resolveHost = defaultResolveHost) {
  if (!isSafeWebhookUrl(raw)) {
    return { ok: false, reason: "webhook URL must be a public https:// address" };
  }
  const host = new URL(raw.trim()).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return { ok: true };
  let addresses;
  try {
    addresses = await resolveHost(host);
  } catch {
    return { ok: false, reason: "webhook host could not be resolved" };
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    return { ok: false, reason: "webhook host resolves to a private address" };
  }
  return { ok: true };
}

export function signWebhookPayload(body, secret) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function inferCurrencyFromLocation(location) {
  const text = String(location || "").toLowerCase();
  if (!text || /\b(singapore|sg|sgp)\b/.test(text)) return "SGD";
  if (/\b(kuala lumpur|kl|malaysia|penang|johor)\b/.test(text)) return "MYR";
  if (/\b(hong kong|hk)\b/.test(text)) return "HKD";
  if (/\b(tokyo|osaka|japan)\b/.test(text)) return "JPY";
  if (/\b(sydney|melbourne|brisbane|perth|australia)\b/.test(text)) return "AUD";
  if (/\b(london|uk|united kingdom|england|britain|manchester|edinburgh)\b/.test(text)) return "GBP";
  if (/\b(zurich|geneva|switzerland)\b/.test(text)) return "CHF";
  if (/\b(canada|toronto|vancouver|montreal)\b/.test(text)) return "CAD";
  if (/\b(bangalore|bengaluru|mumbai|hyderabad|delhi|india|pune)\b/.test(text)) return "INR";
  if (/\b(berlin|munich|paris|dublin|amsterdam|europe|germany|france|ireland|netherlands|spain)\b/.test(text)) return "EUR";
  return "USD";
}

function normalizePeriod(raw) {
  const text = String(raw || "").toLowerCase();
  if (text.includes("hour") || text === "hr") return "hourly";
  if (text.includes("day") || text === "daily") return "daily";
  if (text.includes("month") || text === "mo") return "monthly";
  if (text.includes("year") || text.includes("annum") || text.includes("annual") || text === "yr") return "yearly";
  return undefined;
}

export function buildSalaryInfo({ min, max, currency = "USD", period = "yearly" }) {
  const cleanCurrency = String(currency || "USD").toUpperCase();
  const rate = APPROX_SGD_RATE[cleanCurrency];
  if (!rate) return undefined;
  const lo = Number(min);
  const hi = Number(max);
  const hasMin = Number.isFinite(lo) && lo > 0;
  const hasMax = Number.isFinite(hi) && hi > 0;
  if (!hasMin && !hasMax) return undefined;
  const actualMin = hasMin && hasMax ? Math.min(lo, hi) : hasMin ? lo : hi;
  const actualMax = hasMin && hasMax ? Math.max(lo, hi) : hasMax ? hi : lo;
  const resolvedPeriod = normalizePeriod(period) || (actualMax >= 30_000 ? "yearly" : actualMax <= 300 ? "hourly" : "monthly");
  const mult = MONTHLY_MULTIPLIER[resolvedPeriod];
  const monthlySgdMin = Math.round(actualMin * mult * rate);
  const monthlySgdMax = Math.round(actualMax * mult * rate);
  if (monthlySgdMax < 200 || monthlySgdMin > 150_000) return undefined;
  return {
    min: Math.round(actualMin),
    max: Math.round(actualMax),
    currency: cleanCurrency,
    period: resolvedPeriod,
    monthlySgdMin,
    monthlySgdMax,
  };
}

export function formatSalary(salary) {
  if (!salary) return "Unlisted";
  const suffix = { hourly: "/hr", daily: "/day", monthly: "/mo", yearly: "/yr" }[salary.period] || "";
  const fmt = (n) => n.toLocaleString("en-US");
  return salary.min === salary.max
    ? `${salary.currency} ${fmt(salary.min)}${suffix}`
    : `${salary.currency} ${fmt(salary.min)} - ${fmt(salary.max)}${suffix}`;
}

function currencyFromSymbol(token, location) {
  const raw = String(token || "").trim().toUpperCase();
  if (raw === "S$" || raw === "SG$" || raw === "SGD") return "SGD";
  if (raw === "US$" || raw === "USD") return "USD";
  if (raw === "£" || raw === "GBP") return "GBP";
  if (raw === "€" || raw === "EUR") return "EUR";
  if (raw === "A$" || raw === "AU$" || raw === "AUD") return "AUD";
  if (raw === "C$" || raw === "CA$" || raw === "CAD") return "CAD";
  if (raw === "HK$" || raw === "HKD") return "HKD";
  if (raw === "CHF") return "CHF";
  if (raw === "MYR" || raw === "RM") return "MYR";
  if (raw === "JPY" || raw === "¥") return "JPY";
  if (raw === "INR" || raw === "₹") return "INR";
  if (raw === "$") return inferCurrencyFromLocation(location);
  return inferCurrencyFromLocation(location);
}

function parseAmount(numStr, kSuffix) {
  const clean = Number(String(numStr).replace(/,/g, ""));
  if (!Number.isFinite(clean) || clean <= 0) return NaN;
  return kSuffix ? clean * 1000 : clean;
}

export function extractSalaryFromText(text, { location, dedicatedField = false } = {}) {
  if (typeof text !== "string" || !text.trim()) return undefined;
  const pattern =
    /(?<![A-Za-z])(SGD|USD|GBP|EUR|AUD|CAD|HKD|CHF|MYR|JPY|INR|SG\$|US\$|S\$|A\$|C\$|HK\$|RM|[\$£€¥₹])\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(k)?\s*(?:[-–—]|to)\s*(?:(?:SGD|USD|GBP|EUR|AUD|CAD|HKD|CHF|MYR|JPY|INR|SG\$|US\$|S\$|A\$|C\$|HK\$|RM|[\$£€¥₹])\s*)?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(k)?(?:\s*(?:\/|per\s+|\s+a\s+)?(year|yr|annual(?:ly)?|annum|month|mo|monthly|hour|hr|hourly|day|daily))?/gi;
  for (const match of text.matchAll(pattern)) {
    const [, sym, rawMin, minK, rawMax, maxK, rawPeriod] = match;
    const min = parseAmount(rawMin, minK || (maxK && Number(rawMin.replace(/,/g, "")) < 1000));
    const max = parseAmount(rawMax, maxK);
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue;
    const context = text.slice(Math.max(0, (match.index ?? 0) - 24), (match.index ?? 0) + match[0].length + 24);
    const period = normalizePeriod(rawPeriod || context) || (max >= 30_000 ? "yearly" : dedicatedField ? "monthly" : undefined);
    if (!period && !dedicatedField) continue;
    const parsed = buildSalaryInfo({ min, max, currency: currencyFromSymbol(sym, location), period: period || "yearly" });
    if (parsed) return parsed;
  }
  return undefined;
}

export function detectAtsBoard(input) {
  if (typeof input === "string") {
    return detectAtsBoard({ name: input, url: input });
  }
  if (!input || typeof input !== "object") {
    return { ok: false, error: "Company entry must be an object with name and url (or ats + boardToken)." };
  }
  const name = collapseWhitespace(input.name || "").slice(0, 80);
  if (!name) return { ok: false, error: "Company entry is missing a non-empty name." };

  if (input.ats) {
    const ats = String(input.ats).toLowerCase();
    if (ats === "workday") {
      const wd = input.workday;
      if (!wd?.host || !wd?.tenant || !wd?.site) {
        return { ok: false, error: `${name}: workday requires host, tenant, and site.` };
      }
      if (!isSafeWebhookUrl(`https://${wd.host}`)) {
        return { ok: false, error: `${name}: workday.host must be a public hostname.` };
      }
      return { ok: true, company: { name, ats: "workday", workday: { host: wd.host, tenant: wd.tenant, site: wd.site }, url: input.url || `https://${wd.host}/${wd.site}` } };
    }
    if (ats === "oracle_hcm") {
      const oh = input.oracleHcm;
      if (!oh?.host || !oh?.siteNumber) {
        return { ok: false, error: `${name}: oracle_hcm requires host and siteNumber.` };
      }
      if (!isSafeWebhookUrl(`https://${oh.host}`)) {
        return { ok: false, error: `${name}: oracleHcm.host must be a public hostname.` };
      }
      return { ok: true, company: { name, ats: "oracle_hcm", oracleHcm: { host: oh.host, siteNumber: oh.siteNumber }, url: input.url || `https://${oh.host}/hcmUI/CandidateExperience/en/sites/${oh.siteNumber}/requisitions` } };
    }
    if (["greenhouse", "ashby", "lever", "smartrecruiters"].includes(ats)) {
      const boardToken = collapseWhitespace(input.boardToken || "");
      if (!boardToken) return { ok: false, error: `${name}: ${ats} requires boardToken.` };
      return { ok: true, company: { name, ats, boardToken, url: input.url || "" } };
    }
    if (ats === "portal_only") {
      return { ok: true, company: { name, ats: "portal_only", url: input.url || "" } };
    }
    return { ok: false, error: `${name}: unsupported ats '${ats}'.` };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(String(input.url || "").trim());
  } catch {
    return { ok: false, error: `${name}: provide a valid https:// career portal URL or explicit ats + boardToken.` };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { ok: false, error: `${name}: career portal URL must use https:// or http://.` };
  }
  const host = parsedUrl.hostname.toLowerCase();
  const segments = parsedUrl.pathname.split("/").filter(Boolean);

  if (/^(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io$/.test(host)) {
    const boardToken = segments[0] === "embed" ? parsedUrl.searchParams.get("for")?.trim() : segments[0];
    if (boardToken) return { ok: true, company: { name, ats: "greenhouse", boardToken, url: parsedUrl.toString() } };
  } else if (host === "boards-api.greenhouse.io" && segments[0] === "v1" && segments[1] === "boards" && segments[2]) {
    return { ok: true, company: { name, ats: "greenhouse", boardToken: segments[2], url: parsedUrl.toString() } };
  } else if (host === "jobs.ashbyhq.com" && segments[0]) {
    return { ok: true, company: { name, ats: "ashby", boardToken: segments[0], url: parsedUrl.toString() } };
  } else if (host === "api.ashbyhq.com" && segments[0] === "posting-api" && segments[1] === "job-board" && segments[2]) {
    return { ok: true, company: { name, ats: "ashby", boardToken: segments[2], url: parsedUrl.toString() } };
  } else if ((host === "jobs.lever.co" || host === "jobs.eu.lever.co") && segments[0]) {
    return { ok: true, company: { name, ats: "lever", boardToken: segments[0], url: parsedUrl.toString() } };
  } else if ((host === "api.lever.co" || host === "api.eu.lever.co") && segments[2]) {
    return { ok: true, company: { name, ats: "lever", boardToken: segments[2], url: parsedUrl.toString() } };
  } else if (host === "jobs.smartrecruiters.com" && segments[0]) {
    return { ok: true, company: { name, ats: "smartrecruiters", boardToken: segments[0], url: parsedUrl.toString() } };
  } else if (host === "api.smartrecruiters.com" && segments[0] === "v1" && segments[1] === "companies" && segments[2]) {
    return { ok: true, company: { name, ats: "smartrecruiters", boardToken: segments[2], url: parsedUrl.toString() } };
  } else if (/\.fa(?:\.[a-z0-9-]+)*\.oraclecloud\.com$/.test(host)) {
    const sitesIdx = segments.indexOf("sites");
    const siteNumber = sitesIdx >= 0 ? segments[sitesIdx + 1] : undefined;
    if (siteNumber && /^[A-Za-z0-9_]+$/.test(siteNumber)) {
      return { ok: true, company: { name, ats: "oracle_hcm", oracleHcm: { host, siteNumber }, url: parsedUrl.toString() } };
    }
  } else if (host.endsWith(".myworkdayjobs.com")) {
    const api = segments[0] === "wday" && segments[1] === "cxs";
    const tenant = api ? segments[2] : host.split(".")[0];
    const site = api
      ? segments[3]
      : segments[0] && /^[a-z]{2}(?:[-_][a-z]{2,4})?$/i.test(segments[0])
        ? segments[1]
        : segments[0];
    if (tenant && site) {
      return { ok: true, company: { name, ats: "workday", workday: { host, tenant, site }, url: parsedUrl.toString() } };
    }
  }

  return { ok: true, company: { name, ats: "portal_only", url: parsedUrl.toString() } };
}

function normalizeStringList(values, aliases = {}, maxItems = 20) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const out = [];
  for (const item of values) {
    if (typeof item !== "string") continue;
    const cleaned = collapseWhitespace(item).slice(0, 80);
    if (!cleaned) continue;
    const mapped = aliases[cleaned.toLowerCase()] || cleaned;
    const key = mapped.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(mapped);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function validateConfig(raw, { configDir = DEFAULT_CONFIG_DIR(), checkFiles = true } = {}) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["Config root must be a JSON object."], warnings, normalized: null };
  }

  const candidateRaw = raw.candidate && typeof raw.candidate === "object" ? raw.candidate : {};
  const email = collapseWhitespace(candidateRaw.email || "");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push("candidate.email must be a valid email address.");
  }
  const linkedinUrl = collapseWhitespace(candidateRaw.linkedinUrl || "");
  if (linkedinUrl && !isValidHttpUrl(linkedinUrl)) errors.push("candidate.linkedinUrl must be a valid http(s) URL.");
  const portfolioUrl = collapseWhitespace(candidateRaw.portfolioUrl || "");
  if (portfolioUrl && !isValidHttpUrl(portfolioUrl)) errors.push("candidate.portfolioUrl must be a valid http(s) URL.");

  const resumePath = typeof candidateRaw.resumePath === "string" && candidateRaw.resumePath.trim()
    ? resolve(configDir, candidateRaw.resumePath.trim())
    : "";
  const resumeTextPath = typeof candidateRaw.resumeTextPath === "string" && candidateRaw.resumeTextPath.trim()
    ? resolve(configDir, candidateRaw.resumeTextPath.trim())
    : "";
  if (checkFiles && resumePath) {
    if (!existsSync(resumePath)) {
      warnings.push(`candidate.resumePath does not exist yet: ${resumePath}`);
    } else {
      const ext = extname(resumePath).toLowerCase();
      const size = statSync(resumePath).size;
      if (!RESUME_MIME_TYPES[ext]) errors.push("candidate.resumePath must be .pdf, .docx, .txt, or .md.");
      if (size === 0) errors.push("candidate.resumePath is empty.");
      if (size > MAX_RESUME_BYTES) errors.push("candidate.resumePath exceeds 2 MB limit.");
      if ((ext === ".pdf" || ext === ".docx") && !resumeTextPath) {
        warnings.push("PDF/DOCX resume has no candidate.resumeTextPath sidecar; keyword scoring will use empty resume text until a .txt/.md extract is provided.");
      }
    }
  }
  if (checkFiles && resumeTextPath && !existsSync(resumeTextPath)) {
    warnings.push(`candidate.resumeTextPath does not exist yet: ${resumeTextPath}`);
  }

  const filtersRaw = raw.filters && typeof raw.filters === "object" ? raw.filters : {};
  const companies = [];
  if (!Array.isArray(filtersRaw.companies) || filtersRaw.companies.length === 0) {
    errors.push("filters.companies must contain at least one company entry.");
  } else {
    for (const entry of filtersRaw.companies) {
      const detected = detectAtsBoard(entry);
      if (!detected.ok) {
        errors.push(detected.error);
      } else {
        if (detected.company.ats === "portal_only") {
          warnings.push(`${detected.company.name}: URL is portal_only and cannot be polled via public ATS API.`);
        }
        companies.push(detected.company);
      }
    }
  }

  const jobTitles = normalizeStringList(filtersRaw.jobTitles, ROLE_ALIASES, 20);
  if (!jobTitles.length) errors.push("filters.jobTitles must contain at least one job title.");
  const locations = normalizeStringList(filtersRaw.locations, LOCATION_ALIASES, 20);
  const workplaces = normalizeStringList(filtersRaw.workplaces, {}, 3)
    .map((w) => w.toLowerCase())
    .filter((w) => VALID_WORKPLACES.includes(w));
  const experienceLevels = normalizeStringList(filtersRaw.experienceLevels, {}, 5)
    .map((l) => l.toLowerCase())
    .filter((l) => VALID_EXPERIENCE_LEVELS.includes(l));
  const keywords = normalizeStringList(filtersRaw.keywords, {}, 10);
  const exclude = normalizeStringList(filtersRaw.exclude, {}, 30);

  let minSalary = null;
  if (filtersRaw.minSalary !== undefined && filtersRaw.minSalary !== null && filtersRaw.minSalary !== "") {
    if (typeof filtersRaw.minSalary === "number") {
      if (!Number.isFinite(filtersRaw.minSalary) || filtersRaw.minSalary <= 0) {
        errors.push("filters.minSalary number must be positive (monthly SGD).");
      } else {
        minSalary = buildSalaryInfo({ min: filtersRaw.minSalary, max: filtersRaw.minSalary, currency: "SGD", period: "monthly" });
        if (!minSalary) errors.push("filters.minSalary amount is outside plausible bounds.");
      }
    } else if (typeof filtersRaw.minSalary === "object") {
      const { amount, currency = "SGD", period = "monthly" } = filtersRaw.minSalary;
      const cur = String(currency).toUpperCase();
      if (!APPROX_SGD_RATE[cur]) errors.push(`filters.minSalary.currency '${cur}' is not supported.`);
      else if (!VALID_PERIODS.includes(String(period).toLowerCase())) errors.push(`filters.minSalary.period must be one of ${VALID_PERIODS.join(", ")}.`);
      else if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) errors.push("filters.minSalary.amount must be a positive number.");
      else {
        minSalary = buildSalaryInfo({ min: Number(amount), max: Number(amount), currency: cur, period: String(period).toLowerCase() });
        if (!minSalary) errors.push("filters.minSalary amount is outside plausible bounds.");
      }
    } else {
      errors.push("filters.minSalary must be a number (monthly SGD) or { amount, currency, period }.");
    }
  }

  const maxAgeDays = filtersRaw.maxAgeDays === undefined ? 30 : Number(filtersRaw.maxAgeDays);
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 180) {
    errors.push("filters.maxAgeDays must be an integer between 1 and 180.");
  }

  const scheduleRaw = raw.schedule && typeof raw.schedule === "object" ? raw.schedule : {};
  const cadence = String(scheduleRaw.cadence || "daily").toLowerCase();
  if (!VALID_CADENCES.includes(cadence)) {
    errors.push(`schedule.cadence must be one of ${VALID_CADENCES.join(", ")}.`);
  }
  const time = typeof scheduleRaw.time === "string" && /^\d{2}:\d{2}$/.test(scheduleRaw.time) ? scheduleRaw.time : "09:00";
  const timezone = collapseWhitespace(scheduleRaw.timezone || "UTC") || "UTC";

  const applyRaw = raw.apply && typeof raw.apply === "object" ? raw.apply : {};
  const allowAutoApply = applyRaw.allowAutoApply === true;
  const mode = String(applyRaw.mode || "draft_queue").toLowerCase();
  if (!VALID_MODES.includes(mode)) errors.push(`apply.mode must be one of ${VALID_MODES.join(", ")}.`);

  const maxApplicationsPerRun = applyRaw.maxApplicationsPerRun === undefined ? 5 : Number(applyRaw.maxApplicationsPerRun);
  if (!Number.isInteger(maxApplicationsPerRun) || maxApplicationsPerRun < 1 || maxApplicationsPerRun > 25) {
    errors.push("apply.maxApplicationsPerRun must be an integer between 1 and 25.");
  }
  const dailyCap = applyRaw.dailyCap === undefined ? 10 : Number(applyRaw.dailyCap);
  if (!Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > 50) {
    errors.push("apply.dailyCap must be an integer between 1 and 50.");
  }
  const minMatchScore = applyRaw.minMatchScore === undefined ? 50 : Number(applyRaw.minMatchScore);
  if (!Number.isInteger(minMatchScore) || minMatchScore < 0 || minMatchScore > 100) {
    errors.push("apply.minMatchScore must be an integer between 0 and 100.");
  }

  const webhookUrlEnv = collapseWhitespace(applyRaw.webhookUrlEnv || "PROMPTHIRE_APPLY_WEBHOOK_URL");
  const webhookSecretEnv = collapseWhitespace(applyRaw.webhookSecretEnv || "PROMPTHIRE_APPLY_WEBHOOK_SECRET");
  const resendApiKeyEnv = collapseWhitespace(applyRaw.resendApiKeyEnv || "RESEND_API_KEY");
  const resendFromEmailEnv = collapseWhitespace(applyRaw.resendFromEmailEnv || "RESEND_FROM_EMAIL");

  for (const [label, val] of [
    ["apply.webhookUrlEnv", webhookUrlEnv],
    ["apply.webhookSecretEnv", webhookSecretEnv],
    ["apply.resendApiKeyEnv", resendApiKeyEnv],
    ["apply.resendFromEmailEnv", resendFromEmailEnv],
  ]) {
    if (RAW_SECRET_PATTERNS.some((re) => re.test(val))) {
      errors.push(`${label} looks like a raw secret! Store only an environment variable name here.`);
    } else if (val && !/^[A-Z_][A-Z0-9_]*$/.test(val)) {
      errors.push(`${label} must be an uppercase environment variable name (e.g. RESEND_API_KEY).`);
    }
  }

  const webhookUrl = typeof applyRaw.webhookUrl === "string" ? applyRaw.webhookUrl.trim() : "";
  if (webhookUrl) {
    if (!isSafeWebhookUrl(webhookUrl)) {
      errors.push("apply.webhookUrl must be a public https:// URL.");
    } else {
      warnings.push("Prefer setting apply.webhookUrlEnv instead of storing apply.webhookUrl directly in config.json.");
    }
  }

  const statePath = resolve(configDir, typeof applyRaw.statePath === "string" && applyRaw.statePath.trim() ? applyRaw.statePath.trim() : "./state.json");
  const queuePath = resolve(configDir, typeof applyRaw.queuePath === "string" && applyRaw.queuePath.trim() ? applyRaw.queuePath.trim() : "./queue.json");
  const coverNoteTemplate = typeof applyRaw.coverNoteTemplate === "string" ? applyRaw.coverNoteTemplate.slice(0, 1500) : "";

  if (allowAutoApply && mode === "draft_queue") {
    warnings.push("apply.allowAutoApply is true but apply.mode is 'draft_queue'; applications will still be queued locally.");
  }
  if (mode === "webhook" && !webhookUrl && !process.env[webhookUrlEnv]) {
    warnings.push(`apply.mode is 'webhook' but ${webhookUrlEnv} is not set in the environment; runs will fall back to draft_queue.`);
  }
  if (mode === "email" && !email) {
    warnings.push("apply.mode is 'email' but candidate.email is empty; Resend reply_to will be omitted.");
  }
  if (mode === "email" && (!process.env[resendApiKeyEnv] || !process.env[resendFromEmailEnv])) {
    warnings.push(`apply.mode is 'email' but ${resendApiKeyEnv}/${resendFromEmailEnv} are not both set; runs will fall back to draft_queue.`);
  }

  const normalized = {
    version: 1,
    candidate: {
      fullName: collapseWhitespace(candidateRaw.fullName || "").slice(0, 120),
      email,
      phone: collapseWhitespace(candidateRaw.phone || "").slice(0, 40),
      linkedinUrl,
      portfolioUrl,
      workAuthorization: collapseWhitespace(candidateRaw.workAuthorization || "").slice(0, 120),
      resumePath,
      resumeTextPath,
    },
    filters: {
      companies,
      onlyFollowedCompanies: filtersRaw.onlyFollowedCompanies !== false,
      jobTitles,
      locations,
      workplaces,
      experienceLevels: experienceLevels.length ? experienceLevels : ["any"],
      minSalary,
      includeUnlistedSalary: filtersRaw.includeUnlistedSalary === true,
      keywords,
      exclude,
      maxAgeDays,
    },
    schedule: { cadence, time, timezone },
    apply: {
      allowAutoApply,
      mode,
      webhookUrlEnv,
      webhookSecretEnv,
      webhookUrl,
      resendApiKeyEnv,
      resendFromEmailEnv,
      maxApplicationsPerRun,
      dailyCap,
      minMatchScore,
      statePath,
      queuePath,
      coverNoteTemplate,
    },
  };

  return { ok: errors.length === 0, errors, warnings, normalized };
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithRetry(requestFn, { sleep = defaultSleep } = {}) {
  const response = await requestFn();
  if (response.status !== 429) return response;
  const header = Number(response.headers?.get?.("retry-after") || "0");
  const delay = Number.isFinite(header) && header > 0 ? Math.min(header * 1000, MAX_RETRY_AFTER_MS) : 5_000;
  await sleep(delay);
  return requestFn();
}

function parseWorkdayPostedOn(postedOn, now = new Date()) {
  const text = collapseWhitespace(postedOn || "").toLowerCase();
  if (!text) return undefined;
  if (text.includes("today")) return now.toISOString();
  if (text.includes("yesterday")) return new Date(now.getTime() - DAY_MS).toISOString();
  const match = text.match(/(\d+)\s*\+?\s*days?\s+ago/);
  if (!match?.[1]) return undefined;
  const days = Number(match[1]);
  return new Date(now.getTime() - (text.includes("+") && days >= 30 ? 45 : days) * DAY_MS).toISOString();
}

function labelRemoteOrHybrid(baseLocation, { isRemote = false, isHybrid = false } = {}) {
  const base = collapseWhitespace(baseLocation || "");
  if (isRemote && !/\bremote\b/i.test(base)) return base ? `${base} (Remote)` : "Remote";
  if (isHybrid && !/\bhybrid\b/i.test(base)) return base ? `${base} (Hybrid)` : "Hybrid";
  return base || undefined;
}

export async function fetchBoardJobs(company, { fetchImpl = fetch, sleep = defaultSleep, now = new Date() } = {}) {
  if (company.ats === "portal_only") return [];

  if (company.ats === "greenhouse") {
    const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(company.boardToken)}/jobs?content=true`;
    const res = await fetchWithRetry(
      () => fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(FULL_BOARD_TIMEOUT_MS) }),
      { sleep },
    );
    if (!res.ok) throw new Error(`${company.name} Greenhouse HTTP ${res.status}`);
    const data = await res.json();
    const out = [];
    for (const job of data?.jobs || []) {
      const title = collapseWhitespace(decodeHtmlEntities(job.title || ""));
      const jobUrl = collapseWhitespace(job.absolute_url || "");
      const canonicalUrl = canonicalJobUrl(jobUrl);
      if (!title || !canonicalUrl) continue;
      const description = htmlToText(job.content || "");
      const places = [job.location?.name, ...(job.offices || []).flatMap((o) => [o.name, o.location])]
        .map((p) => collapseWhitespace(decodeHtmlEntities(p || "")))
        .filter(Boolean);
      const rawLoc = [...new Map(places.map((p) => [p.toLowerCase(), p])).values()].join("; ");
      const location = labelRemoteOrHybrid(rawLoc, {
        isRemote: /\b(remote|work from home|distributed)\b/i.test(`${rawLoc} ${title} ${description.slice(0, 400)}`),
        isHybrid: /\bhybrid\b/i.test(`${rawLoc} ${description.slice(0, 400)}`),
      });
      const localCur = inferCurrencyFromLocation(location);
      const ranges = (job.pay_input_ranges || []).filter((r) => r.min_cents || r.max_cents);
      const chosen = ranges.find((r) => String(r.currency_type || "").toUpperCase() === localCur) || ranges[0];
      const salary = (chosen
        ? buildSalaryInfo({
            min: chosen.min_cents ? chosen.min_cents / 100 : undefined,
            max: chosen.max_cents ? chosen.max_cents / 100 : undefined,
            currency: chosen.currency_type || "USD",
          })
        : undefined) || extractSalaryFromText(description, { location });
      const contactEmail = extractApplicationEmail(description);
      out.push({
        title,
        company: company.name,
        location: location || "",
        url: jobUrl,
        canonicalUrl,
        source: "boards.greenhouse.io",
        postedAt: job.updated_at || job.first_published || undefined,
        ...(salary ? { salary } : {}),
        ...(contactEmail ? { contactEmail } : {}),
        snippet: description.slice(0, MAX_SNIPPET_CHARS),
      });
    }
    return out;
  }

  if (company.ats === "ashby") {
    const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company.boardToken)}?includeCompensation=true`;
    const res = await fetchWithRetry(
      () => fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(FULL_BOARD_TIMEOUT_MS) }),
      { sleep },
    );
    if (!res.ok) throw new Error(`${company.name} Ashby HTTP ${res.status}`);
    const data = await res.json();
    const out = [];
    for (const job of data?.jobs || []) {
      if (job.isListed === false) continue;
      const title = collapseWhitespace(job.title || "");
      const jobUrl = collapseWhitespace(job.jobUrl || (job.id ? `https://jobs.ashbyhq.com/${company.boardToken}/${job.id}` : ""));
      const canonicalUrl = canonicalJobUrl(jobUrl);
      if (!title || !canonicalUrl) continue;
      const description = collapseWhitespace(job.descriptionPlain || htmlToText(job.descriptionHtml || ""));
      const places = [job.location, ...(job.secondaryLocations || []).map((l) => l.location)]
        .map((p) => collapseWhitespace(p || ""))
        .filter(Boolean);
      const location = labelRemoteOrHybrid([...new Set(places)].join("; "), {
        isRemote: Boolean(job.isRemote) || /^remote$/i.test(job.workplaceType || ""),
        isHybrid: /^hybrid$/i.test(job.workplaceType || ""),
      });
      const tiers = [];
      for (const tier of job.compensation?.compensationTiers || []) {
        for (const comp of tier.components || []) {
          if (comp.compensationType && !/salary|base/i.test(comp.compensationType)) continue;
          const currency = String(comp.currencyCode || "USD").toUpperCase();
          const built = buildSalaryInfo({ min: comp.minValue, max: comp.maxValue, currency, period: normalizePeriod(comp.interval) });
          if (built) tiers.push({ currency, salary: built });
        }
      }
      const localCur = inferCurrencyFromLocation(location);
      const compSummary = job.compensation?.scrapeableCompensationSalarySummary || job.compensation?.compensationTierSummary;
      const salary =
        (tiers.length ? (tiers.find((t) => t.currency === localCur) || tiers[0]).salary : undefined) ||
        (compSummary ? extractSalaryFromText(compSummary, { location, dedicatedField: true }) : undefined) ||
        extractSalaryFromText(description, { location });
      const contactEmail = extractApplicationEmail(description);
      out.push({
        title,
        company: company.name,
        location: location || "",
        url: jobUrl,
        canonicalUrl,
        source: "jobs.ashbyhq.com",
        postedAt: job.publishedAt || undefined,
        ...(salary ? { salary } : {}),
        ...(contactEmail ? { contactEmail } : {}),
        snippet: description.slice(0, MAX_SNIPPET_CHARS),
      });
    }
    return out;
  }

  if (company.ats === "lever") {
    const isEu = (company.url || "").includes(".eu.lever.co");
    const url = `https://${isEu ? "api.eu.lever.co" : "api.lever.co"}/v0/postings/${encodeURIComponent(company.boardToken)}?mode=json`;
    const res = await fetchWithRetry(
      () => fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(FULL_BOARD_TIMEOUT_MS) }),
      { sleep },
    );
    if (!res.ok) throw new Error(`${company.name} Lever HTTP ${res.status}`);
    const jobs = await res.json();
    if (!Array.isArray(jobs)) return [];
    const out = [];
    for (const job of jobs) {
      const title = collapseWhitespace(job.text || "");
      const jobUrl = collapseWhitespace(job.hostedUrl || "");
      const canonicalUrl = canonicalJobUrl(jobUrl);
      if (!title || !canonicalUrl) continue;
      const description = collapseWhitespace(job.descriptionPlain || htmlToText(job.description || ""));
      const places = [job.categories?.location, ...(job.categories?.allLocations || [])]
        .map((p) => collapseWhitespace(p || ""))
        .filter(Boolean);
      const location = labelRemoteOrHybrid([...new Set(places)].join("; "), {
        isRemote: /^remote$/i.test(job.workplaceType || ""),
        isHybrid: /^hybrid$/i.test(job.workplaceType || ""),
      });
      const structured = job.salaryRange
        ? buildSalaryInfo({
            min: job.salaryRange.min,
            max: job.salaryRange.max,
            currency: job.salaryRange.currency || "USD",
            period: normalizePeriod(job.salaryRange.interval),
          })
        : undefined;
      const salary = structured || extractSalaryFromText(description, { location });
      const contactEmail = extractApplicationEmail(description);
      out.push({
        title,
        company: company.name,
        location: location || "",
        url: jobUrl,
        canonicalUrl,
        source: isEu ? "jobs.eu.lever.co" : "jobs.lever.co",
        postedAt: typeof job.createdAt === "number" ? new Date(job.createdAt).toISOString() : undefined,
        ...(salary ? { salary } : {}),
        ...(contactEmail ? { contactEmail } : {}),
        snippet: description.slice(0, MAX_SNIPPET_CHARS),
      });
    }
    return out;
  }

  if (company.ats === "workday") {
    const { host, tenant, site } = company.workday;
    const url = `https://${host}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}/jobs`;
    const seen = new Set();
    const out = [];
    let total = Number.POSITIVE_INFINITY;
    for (let page = 0; page < WORKDAY_MAX_PAGES; page += 1) {
      const offset = page * WORKDAY_PAGE_SIZE;
      if (offset >= total) break;
      if (page > 0) await sleep(WORKDAY_PAGE_DELAY_MS);
      const res = await fetchWithRetry(
        () => fetchImpl(url, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT },
          body: JSON.stringify({ appliedFacets: {}, limit: WORKDAY_PAGE_SIZE, offset, searchText: "" }),
          signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
        }),
        { sleep },
      );
      if (!res.ok) {
        if (page === 0) throw new Error(`${company.name} Workday HTTP ${res.status}`);
        break;
      }
      const data = await res.json();
      if (page === 0 && typeof data?.total === "number") total = data.total;
      let added = 0;
      for (const item of data?.jobPostings || []) {
        const externalPath = String(item.externalPath || "").trim();
        const title = collapseWhitespace(item.title || "");
        if (!externalPath || !title || seen.has(externalPath)) continue;
        seen.add(externalPath);
        added += 1;
        const jobUrl = `https://${host}/${site}${externalPath.startsWith("/") ? "" : "/"}${externalPath}`;
        const bullets = (item.bulletFields || []).map((b) => collapseWhitespace(b)).filter(Boolean).join(" · ");
        const location = labelRemoteOrHybrid(item.locationsText || "", {
          isRemote: /\bremote\b/i.test(`${item.locationsText || ""} ${bullets}`) && !/\b(?:not|non)[- ]remote\b/i.test(bullets),
        });
        const salary = extractSalaryFromText(bullets, { location });
        out.push({
          title,
          company: company.name,
          location: location || "",
          url: jobUrl,
          canonicalUrl: canonicalJobUrl(jobUrl) || jobUrl,
          source: host,
          postedAt: parseWorkdayPostedOn(item.postedOn, now),
          ...(salary ? { salary } : {}),
          snippet: bullets.slice(0, MAX_SNIPPET_CHARS),
        });
      }
      if (!added) break;
    }
    return out;
  }

  if (company.ats === "smartrecruiters") {
    const seen = new Set();
    const out = [];
    let total = Number.POSITIVE_INFINITY;
    const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    for (let page = 0; page < SMARTRECRUITERS_MAX_PAGES; page += 1) {
      const offset = page * SMARTRECRUITERS_PAGE_SIZE;
      if (offset >= total) break;
      if (page > 0) await sleep(250);
      const url = new URL(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company.boardToken)}/postings`);
      url.searchParams.set("limit", String(SMARTRECRUITERS_PAGE_SIZE));
      if (offset) url.searchParams.set("offset", String(offset));
      const res = await fetchWithRetry(
        () => fetchImpl(url.toString(), { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) }),
        { sleep },
      );
      if (!res.ok) {
        if (page === 0) throw new Error(`${company.name} SmartRecruiters HTTP ${res.status}`);
        break;
      }
      const data = await res.json();
      if (typeof data?.totalFound === "number") total = data.totalFound;
      let added = 0;
      for (const item of data?.content || []) {
        const title = collapseWhitespace(item.name || "");
        if (!item.id || !title || seen.has(item.id)) continue;
        seen.add(item.id);
        added += 1;
        let country = item.location?.country || "";
        if (/^[a-z]{2}$/i.test(country)) {
          try { country = regionNames.of(country.toUpperCase()) || country; } catch { /* keep code */ }
        }
        const rawLoc = [item.location?.city, country]
          .filter(Boolean)
          .filter((part, idx, arr) => idx === 0 || part.toLowerCase() !== arr[0].toLowerCase())
          .join(", ");
        const location = labelRemoteOrHybrid(rawLoc, { isRemote: Boolean(item.location?.remote) });
        const jobUrl = `https://jobs.smartrecruiters.com/${encodeURIComponent(company.boardToken)}/${encodeURIComponent(item.id)}`;
        out.push({
          title,
          company: company.name,
          location: location || "",
          url: jobUrl,
          canonicalUrl: canonicalJobUrl(jobUrl) || jobUrl,
          source: "jobs.smartrecruiters.com",
          postedAt: item.releasedDate || undefined,
          snippet: [item.department?.label, item.experienceLevel?.label].filter(Boolean).join(" · "),
        });
      }
      if (!added) break;
    }
    return out;
  }

  if (company.ats === "oracle_hcm") {
    const { host, siteNumber } = company.oracleHcm;
    const seen = new Set();
    const out = [];
    for (let page = 0; page < ORACLE_MAX_PAGES; page += 1) {
      if (page > 0) await sleep(250);
      const finder = [
        `findReqs;siteNumber=${siteNumber}`,
        `limit=${ORACLE_PAGE_SIZE}`,
        `offset=${page * ORACLE_PAGE_SIZE}`,
        "sortBy=POSTING_DATES_DESC",
      ].join(",");
      const url = `https://${host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=${finder}`;
      const res = await fetchWithRetry(
        () => fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) }),
        { sleep },
      );
      if (!res.ok) {
        if (page === 0) throw new Error(`${company.name} Oracle HCM HTTP ${res.status}`);
        break;
      }
      const data = await res.json();
      const list = data?.items?.[0]?.requisitionList || [];
      for (const item of list) {
        const title = collapseWhitespace(item.Title || "");
        if (!item.Id || !title || seen.has(item.Id)) continue;
        seen.add(item.Id);
        const places = [item.PrimaryLocation, ...(item.secondaryLocations || []).map((s) => s.Name)]
          .map((p) => collapseWhitespace(p || ""))
          .filter(Boolean);
        const location = labelRemoteOrHybrid([...new Set(places)].join("; "), {
          isRemote: /remote/i.test(item.WorkplaceType || ""),
        });
        const jobUrl = `https://${host}/hcmUI/CandidateExperience/en/sites/${siteNumber}/job/${encodeURIComponent(item.Id)}`;
        out.push({
          title,
          company: company.name,
          location: location || "",
          url: jobUrl,
          canonicalUrl: canonicalJobUrl(jobUrl) || jobUrl,
          source: host,
          postedAt: item.PostedDate || undefined,
          snippet: collapseWhitespace([item.JobFamily, item.JobFunction, item.ShortDescriptionStr].filter(Boolean).join(" · ")).slice(0, MAX_SNIPPET_CHARS),
        });
      }
      if (list.length < ORACLE_PAGE_SIZE) break;
    }
    return out;
  }

  return [];
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9+#.-]+/g, " ")
    .split(" ")
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function matchesTitle(jobTitle, targetTitles) {
  if (!targetTitles.length) return true;
  const titleLower = jobTitle.toLowerCase();
  const titleTokens = new Set(tokenize(jobTitle));
  return targetTitles.some((target) => {
    const tLower = target.toLowerCase();
    if (titleLower.includes(tLower)) return true;
    const tokens = tokenize(target);
    const distinctive = tokens.filter((tok) => !GENERIC_ROLE_WORDS.has(tok));
    if (!distinctive.length) return tokens.some((tok) => titleTokens.has(tok));
    return distinctive.every((tok) => titleTokens.has(tok));
  });
}

function matchesLocation(job, preferredLocations) {
  if (!preferredLocations.length) return true;
  const haystack = `${job.location || ""} ${job.title || ""}`.toLowerCase();
  return preferredLocations.some((pref) => {
    const p = pref.toLowerCase();
    if (p === "remote") return /\b(remote|anywhere|distributed)\b/i.test(haystack);
    if (p === "singapore") return /\b(singapore|sg|sgp)\b/i.test(haystack);
    return haystack.includes(p);
  });
}

function matchesWorkplace(job, workplaces) {
  if (!workplaces.length || workplaces.length === 3) return true;
  const text = `${job.location || ""} ${job.title || ""} ${job.snippet || ""}`.toLowerCase();
  const isRemote = /\bremote\b/i.test(text);
  const isHybrid = /\bhybrid\b/i.test(text);
  if (workplaces.includes("remote") && isRemote) return true;
  if (workplaces.includes("hybrid") && isHybrid) return true;
  if (workplaces.includes("onsite") && !isRemote && !isHybrid) return true;
  return false;
}

function matchesExperience(job, levels) {
  if (!levels.length || levels.includes("any")) return true;
  const text = `${job.title} ${job.snippet || ""}`;
  const match = text.match(/\b(\d{1,2})\s*\+?\s*(?:to\s*\d{1,2}\s*)?years?\b/i);
  if (!match) {
    const lower = job.title.toLowerCase();
    if (/\b(intern|internship)\b/.test(lower)) return levels.includes("entry");
    if (/\b(senior|staff|principal|lead)\b/.test(lower)) return levels.includes("senior");
    return true;
  }
  const years = Number(match[1]);
  return levels.some((level) => {
    const band = EXPERIENCE_BANDS[level];
    return band ? years >= band[0] && years <= band[1] : true;
  });
}

function matchesSalary(job, minSalary, includeUnlistedSalary) {
  if (!minSalary) return true;
  if (!job.salary) return includeUnlistedSalary;
  return job.salary.monthlySgdMax >= minSalary.monthlySgdMin;
}

export function matchAndScoreJob(job, filters, resumeText = "", now = new Date()) {
  if (filters.maxAgeDays && job.postedAt) {
    const postedMs = Date.parse(job.postedAt);
    if (Number.isFinite(postedMs) && now.getTime() - postedMs > filters.maxAgeDays * DAY_MS) {
      return null;
    }
  }
  const combined = `${job.company} ${job.title} ${job.location} ${job.snippet || ""}`.toLowerCase();
  if (filters.exclude.some((term) => combined.includes(term.toLowerCase()))) return null;
  if (filters.keywords.length && !filters.keywords.every((kw) => combined.includes(kw.toLowerCase()))) return null;
  if (!matchesTitle(job.title, filters.jobTitles)) return null;
  if (!matchesLocation(job, filters.locations)) return null;
  if (!matchesWorkplace(job, filters.workplaces)) return null;
  if (!matchesExperience(job, filters.experienceLevels)) return null;
  if (!matchesSalary(job, filters.minSalary, filters.includeUnlistedSalary)) return null;

  const jobTokens = new Set(tokenize(`${job.title} ${job.snippet || ""}`));
  const resumeTokens = [...new Set(tokenize(resumeText))];
  const matchedTerms = resumeTokens.filter((tok) => jobTokens.has(tok)).slice(0, 8);
  const titleMatch = job.title.toLowerCase();
  const exactTitleBonus = filters.jobTitles.some((t) => titleMatch.includes(t.toLowerCase())) ? 35 : 22;
  const locationBonus = filters.locations.length ? 20 : 15;
  const salaryBonus = filters.minSalary ? (job.salary ? 15 : 5) : 10;
  const resumeBonus = resumeTokens.length ? Math.min(30, Math.round((matchedTerms.length / Math.min(8, Math.max(3, resumeTokens.length))) * 30)) : 20;
  const score = Math.max(0, Math.min(100, exactTitleBonus + locationBonus + salaryBonus + resumeBonus));

  return { ...job, score, matchedTerms };
}

export function buildCoverNote(candidate, job, template = "") {
  const skills = Array.isArray(job.matchedTerms) && job.matchedTerms.length ? job.matchedTerms.slice(0, 5).join(", ") : "";
  const fullName = candidate.fullName || "Candidate";
  if (template && template.trim()) {
    return template
      .replaceAll("{{company}}", job.company)
      .replaceAll("{{title}}", job.title)
      .replaceAll("{{location}}", job.location || "")
      .replaceAll("{{fullName}}", fullName)
      .replaceAll("{{skills}}", skills)
      .replaceAll("{{workAuthorization}}", candidate.workAuthorization || "")
      .trim()
      .slice(0, 2000);
  }
  const skillSentence = skills ? ` My background directly aligns with this role across ${skills}.` : "";
  const authSentence = candidate.workAuthorization ? ` Work authorization: ${candidate.workAuthorization}.` : "";
  const links = [candidate.linkedinUrl, candidate.portfolioUrl].filter(Boolean).join(" | ");
  const signOff = [fullName, candidate.email, links].filter(Boolean).join(" · ");
  return [
    `Hi ${job.company} Hiring Team,`,
    "",
    `I'm excited to apply for the ${job.title} role${job.location ? ` (${job.location})` : ""}.${skillSentence}${authSentence} I've attached my resume for your review and would welcome the chance to discuss how I can contribute.`,
    "",
    "Best regards,",
    signOff,
  ].join("\n");
}

function readJsonOrDefault(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* Windows ignores POSIX mode bits */ }
}

function utcDateKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function loadResume(candidate) {
  let text = "";
  if (candidate.resumeTextPath && existsSync(candidate.resumeTextPath)) {
    text = sanitizeUntrustedText(readFileSync(candidate.resumeTextPath, "utf8"), 20_000);
  }
  let file = null;
  if (candidate.resumePath && existsSync(candidate.resumePath)) {
    const ext = extname(candidate.resumePath).toLowerCase();
    const bytes = readFileSync(candidate.resumePath);
    if (!text && (ext === ".txt" || ext === ".md")) {
      text = sanitizeUntrustedText(bytes.toString("utf8"), 20_000);
    }
    file = {
      fileName: candidate.resumePath.split(/[/\\]/).pop(),
      mimeType: RESUME_MIME_TYPES[ext] || "application/octet-stream",
      sizeBytes: bytes.byteLength,
      base64: bytes.toString("base64"),
      text,
    };
  }
  return { text, file };
}

export async function dispatchApplication({
  config,
  job,
  resumeFile,
  coverNote,
  env = process.env,
  fetchImpl = fetch,
  resolveHost = defaultResolveHost,
}) {
  const { apply, candidate } = config;

  if (apply.mode === "webhook") {
    const webhookUrl = (env[apply.webhookUrlEnv] || apply.webhookUrl || "").trim();
    const webhookSecret = (env[apply.webhookSecretEnv] || "").trim();
    if (!webhookUrl) {
      return { status: "ready_to_submit", channel: "assisted", detail: `No webhook URL configured (${apply.webhookUrlEnv}). Saved to draft queue.` };
    }
    const target = await checkWebhookTarget(webhookUrl, resolveHost);
    if (!target.ok) {
      return { status: "ready_to_submit", channel: "assisted", detail: `Webhook blocked (${target.reason}). Saved to draft queue.` };
    }
    const payload = JSON.stringify({
      event: "job_apply",
      requestedAt: new Date().toISOString(),
      candidate: {
        fullName: candidate.fullName,
        email: candidate.email,
        phone: candidate.phone,
        linkedinUrl: candidate.linkedinUrl,
        portfolioUrl: candidate.portfolioUrl,
        workAuthorization: candidate.workAuthorization,
      },
      resume: resumeFile
        ? {
            fileName: resumeFile.fileName,
            mimeType: resumeFile.mimeType,
            sizeBytes: resumeFile.sizeBytes,
            text: resumeFile.text,
            base64: resumeFile.base64,
          }
        : null,
      job: {
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        canonicalUrl: job.canonicalUrl,
        source: job.source,
        ...(job.salary ? { salary: formatSalary(job.salary) } : {}),
        snippet: job.snippet,
        ...(job.contactEmail ? { contactEmail: job.contactEmail } : {}),
      },
      coverNote,
    });
    try {
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          ...(webhookSecret ? { "x-prompthire-signature": signWebhookPayload(payload, webhookSecret) } : {}),
        },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        return { status: "submitted_webhook", channel: "webhook", detail: `Dispatched via HTTPS webhook (HTTP ${res.status}).` };
      }
      return { status: "ready_to_submit", channel: "assisted", detail: `Webhook responded HTTP ${res.status}. Saved to draft queue.` };
    } catch (error) {
      return { status: "ready_to_submit", channel: "assisted", detail: `Webhook request failed (${error.message}). Saved to draft queue.` };
    }
  }

  if (apply.mode === "email") {
    const apiKey = (env[apply.resendApiKeyEnv] || "").trim();
    const fromEmail = (env[apply.resendFromEmailEnv] || "").trim();
    const recipientEmail = extractApplicationEmail(job.contactEmail) || extractApplicationEmail(job.snippet);
    if (!apiKey || !fromEmail) {
      return { status: "ready_to_submit", channel: "assisted", detail: `Resend env vars (${apply.resendApiKeyEnv}/${apply.resendFromEmailEnv}) not set. Saved to draft queue.` };
    }
    if (!recipientEmail) {
      return { status: "ready_to_submit", channel: "assisted", detail: "No verified hiring email in posting (portal requires interactive submission). Saved to draft queue." };
    }
    try {
      const res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          from: fromEmail,
          to: [recipientEmail],
          ...(candidate.email ? { reply_to: candidate.email } : {}),
          subject: `Application: ${job.title}${candidate.fullName ? ` — ${candidate.fullName}` : ""}`,
          text: `${coverNote}\n\nJob link: ${job.url}`,
          ...(resumeFile ? { attachments: [{ filename: resumeFile.fileName, content: resumeFile.base64 }] } : {}),
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        return { status: "submitted_email", channel: "email", recipientEmail, detail: `Emailed resume to ${recipientEmail}.` };
      }
      return { status: "ready_to_submit", channel: "assisted", recipientEmail, detail: `Resend responded HTTP ${res.status}. Saved to draft queue.` };
    } catch (error) {
      return { status: "ready_to_submit", channel: "assisted", recipientEmail, detail: `Resend request failed (${error.message}). Saved to draft queue.` };
    }
  }

  return { status: "ready_to_submit", channel: "assisted", detail: "Queued for review and manual submission (draft_queue mode)." };
}

function loadValidatedConfig(configPath, options = {}) {
  if (!existsSync(configPath)) {
    throw new Error(`Config not found at ${configPath}. Run 'init' first.`);
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  const result = validateConfig(raw, { configDir: dirname(configPath), ...options });
  if (!result.ok) {
    throw new Error(`Invalid config:\n- ${result.errors.join("\n- ")}`);
  }
  return result;
}

function loadState(statePath) {
  const data = readJsonOrDefault(statePath, { version: 1, dailySends: {}, applications: {} });
  data.dailySends ??= {};
  data.applications ??= {};
  return data;
}

function loadQueue(queuePath) {
  const data = readJsonOrDefault(queuePath, { version: 1, items: [] });
  data.items = Array.isArray(data.items) ? data.items : [];
  return data;
}

function upsertQueueItem(queue, item) {
  const idx = queue.items.findIndex((existing) => existing.canonicalUrl === item.canonicalUrl);
  if (idx >= 0) queue.items[idx] = { ...queue.items[idx], ...item };
  else queue.items.push(item);
}

function starterConfig() {
  return {
    version: 1,
    candidate: {
      fullName: "",
      email: "",
      phone: "",
      linkedinUrl: "",
      portfolioUrl: "",
      workAuthorization: "",
      resumePath: "./resume.pdf",
      resumeTextPath: "./resume.txt",
    },
    filters: {
      companies: [
        { name: "Stripe", url: "https://boards.greenhouse.io/stripe" },
      ],
      onlyFollowedCompanies: true,
      jobTitles: ["Software Engineer"],
      locations: ["Singapore", "Remote"],
      workplaces: ["remote", "hybrid", "onsite"],
      experienceLevels: ["any"],
      minSalary: { amount: 8000, currency: "SGD", period: "monthly" },
      includeUnlistedSalary: true,
      keywords: [],
      exclude: ["Intern"],
      maxAgeDays: 30,
    },
    schedule: { cadence: "weekdays", time: "09:00", timezone: "UTC" },
    apply: {
      allowAutoApply: false,
      mode: "draft_queue",
      webhookUrlEnv: "PROMPTHIRE_APPLY_WEBHOOK_URL",
      webhookSecretEnv: "PROMPTHIRE_APPLY_WEBHOOK_SECRET",
      resendApiKeyEnv: "RESEND_API_KEY",
      resendFromEmailEnv: "RESEND_FROM_EMAIL",
      maxApplicationsPerRun: 5,
      dailyCap: 10,
      minMatchScore: 50,
      statePath: "./state.json",
      queuePath: "./queue.json",
      coverNoteTemplate: "",
    },
  };
}

function scheduleSnippets(configPath, schedule) {
  const [hour = "09", minute = "00"] = (schedule.time || "09:00").split(":");
  const cronDays = schedule.cadence === "weekdays" ? "1-5" : schedule.cadence === "weekly" ? "1" : "*";
  const cronExpr = `${Number(minute)} ${Number(hour)} * * ${cronDays}`;
  const scriptPath = fileURLToPath(import.meta.url);
  const cmd = `node "${scriptPath}" apply --config "${configPath}" --queue`;
  const psDays = schedule.cadence === "weekdays" ? "Monday,Tuesday,Wednesday,Thursday,Friday" : schedule.cadence === "weekly" ? "Monday" : "";
  const psTrigger = psDays ? `-Weekly -DaysOfWeek ${psDays} -At "${schedule.time}"` : `-Daily -At "${schedule.time}"`;
  return {
    cron: `${cronExpr} ${cmd}`,
    windowsTaskScheduler: `Register-ScheduledTask -TaskName "PromptHireAutoApply" -Trigger (New-ScheduledTaskTrigger ${psTrigger}) -Action (New-ScheduledTaskAction -Execute "node" -Argument '"${scriptPath}" apply --config "${configPath}" --queue')`,
    note: "Replace --queue with --send only after setting apply.allowAutoApply: true and exporting webhook/email env vars.",
  };
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || "help", flags };
}

async function scanBoards(config) {
  const resume = loadResume(config.candidate);
  const matches = [];
  const errors = [];
  const now = new Date();
  for (const company of config.filters.companies) {
    if (company.ats === "portal_only") {
      errors.push(`${company.name}: skipped (portal_only requires manual portal visit).`);
      continue;
    }
    try {
      const jobs = await fetchBoardJobs(company, { now });
      for (const job of jobs) {
        const scored = matchAndScoreJob(job, config.filters, resume.text, now);
        if (scored) matches.push(scored);
      }
    } catch (error) {
      errors.push(`${company.name}: ${error.message}`);
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return { matches, errors, resume };
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const configPath = resolve(String(flags.config || DEFAULT_CONFIG_PATH()));
  const asJson = Boolean(flags.json);

  if (command === "help" || command === "--help" || flags.help) {
    console.log([
      "Usage: node prompthire.mjs <command> [options]",
      "",
      "Commands:",
      "  init            Create starter config (default ~/.config/prompthire/config.json)",
      "  validate        Validate config, ATS board URLs, resume path, and safety settings",
      "  scan            Poll configured public ATS boards and show ranked matches",
      "  apply           Preview matched applications (dry-run by default; --queue or --send)",
      "  status          Show tracked applications, queue count, and daily send cap usage",
      "  mark            Update status/notes for an application (--url --status [--notes])",
      "  print-schedule  Print cron and Windows Task Scheduler snippets",
      "",
      "Options:",
      "  --config <path>  Path to config.json",
      "  --json           Emit machine-readable JSON",
      "  --force          Overwrite existing config on init",
      "  --queue          Save matched drafts to queue.json (no external sends)",
      "  --send           Dispatch via webhook/email (requires allowAutoApply: true)",
      "  --dry-run        Force preview-only mode (overrides --queue / --send)",
      "  --job-url <url>  Limit apply to a single matching posting",
    ].join("\n"));
    return;
  }

  if (command === "init") {
    if (existsSync(configPath) && !flags.force) {
      console.error(`Config already exists at ${configPath}. Pass --force to overwrite.`);
      process.exitCode = 1;
      return;
    }
    writeJsonAtomic(configPath, starterConfig());
    console.log(asJson ? JSON.stringify({ created: configPath }) : `Created starter config at ${configPath} (allowAutoApply: false, mode: draft_queue).`);
    return;
  }

  if (command === "validate") {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const result = validateConfig(raw, { configDir: dirname(configPath) });
    if (asJson) {
      console.log(JSON.stringify({ ok: result.ok, errors: result.errors, warnings: result.warnings, companies: result.normalized?.filters.companies || [] }, null, 2));
    } else {
      console.log(result.ok ? `Config valid: ${configPath}` : `Config invalid: ${configPath}`);
      for (const e of result.errors) console.error(`  ERROR: ${e}`);
      for (const w of result.warnings) console.warn(`  WARN:  ${w}`);
      if (result.ok) {
        console.log(`  Companies: ${result.normalized.filters.companies.map((c) => `${c.name} (${c.ats})`).join(", ")}`);
        console.log(`  Mode: ${result.normalized.apply.mode} (allowAutoApply=${result.normalized.apply.allowAutoApply})`);
      }
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const { normalized: config, warnings } = loadValidatedConfig(configPath);

  if (command === "scan") {
    const { matches, errors } = await scanBoards(config);
    const state = loadState(config.apply.statePath);
    const enriched = matches.map((job) => ({
      ...job,
      salaryFormatted: formatSalary(job.salary),
      existingStatus: state.applications[job.canonicalUrl]?.status || null,
    }));
    if (asJson) {
      console.log(JSON.stringify({ count: enriched.length, matches: enriched, warnings: [...warnings, ...errors] }, null, 2));
      return;
    }
    console.log(`Found ${enriched.length} matching role(s):`);
    for (const job of enriched) {
      const seenTag = job.existingStatus ? ` [${job.existingStatus}]` : "";
      console.log(`- [${job.score}] ${job.company} — ${job.title} | ${job.location || "N/A"} | ${job.salaryFormatted}${seenTag}\n  ${job.url}`);
    }
    for (const w of [...warnings, ...errors]) console.warn(`WARN: ${w}`);
    return;
  }

  if (command === "apply") {
    const dryRun = Boolean(flags["dry-run"]) || (!flags.queue && !flags.send);
    const requestedSend = Boolean(flags.send) && !dryRun;
    const canAutoSend = requestedSend && config.apply.allowAutoApply && config.apply.mode !== "draft_queue";
    const { matches, errors, resume } = await scanBoards(config);
    const state = loadState(config.apply.statePath);
    const queue = loadQueue(config.apply.queuePath);
    const today = utcDateKey();
    let sentToday = Number(state.dailySends[today] || 0);
    const filterCanonical = flags["job-url"] ? canonicalJobUrl(String(flags["job-url"])) : "";

    const eligible = matches.filter((job) => {
      if (filterCanonical && job.canonicalUrl !== filterCanonical) return false;
      if (job.score < config.apply.minMatchScore) return false;
      const prev = state.applications[job.canonicalUrl];
      return !prev;
    }).slice(0, config.apply.maxApplicationsPerRun);

    const results = [];
    for (const job of eligible) {
      const coverNote = buildCoverNote(config.candidate, job, config.apply.coverNoteTemplate);
      if (dryRun) {
        results.push({
          action: "dry_run",
          company: job.company,
          title: job.title,
          score: job.score,
          url: job.url,
          salary: formatSalary(job.salary),
          wouldSendExternally: Boolean(requestedSend && config.apply.allowAutoApply),
          coverNotePreview: coverNote,
        });
        continue;
      }

      const nowIso = new Date().toISOString();
      if (!canAutoSend || sentToday >= config.apply.dailyCap) {
        const reason = !requestedSend
          ? "Saved to draft queue (--queue)."
          : !config.apply.allowAutoApply
            ? "allowAutoApply is false; saved to draft queue instead of sending."
            : config.apply.mode === "draft_queue"
              ? "apply.mode is draft_queue; saved to draft queue."
              : `Daily cap reached (${config.apply.dailyCap}/day); saved to draft queue.`;
        const record = {
          canonicalUrl: job.canonicalUrl,
          url: job.url,
          company: job.company,
          title: job.title,
          location: job.location,
          salary: formatSalary(job.salary),
          score: job.score,
          status: "ready_to_submit",
          channel: "assisted",
          detail: reason,
          coverNote,
          ...(job.contactEmail ? { recipientEmail: job.contactEmail } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        state.applications[job.canonicalUrl] = record;
        upsertQueueItem(queue, record);
        results.push(record);
        continue;
      }

      // Reserve before external dispatch so crashes/retries never double-apply.
      state.applications[job.canonicalUrl] = {
        canonicalUrl: job.canonicalUrl,
        url: job.url,
        company: job.company,
        title: job.title,
        status: "in_flight",
        channel: config.apply.mode,
        coverNote,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      writeJsonAtomic(config.apply.statePath, state);

      const outcome = await dispatchApplication({
        config,
        job,
        resumeFile: resume.file,
        coverNote,
      });
      const finalized = {
        canonicalUrl: job.canonicalUrl,
        url: job.url,
        company: job.company,
        title: job.title,
        location: job.location,
        salary: formatSalary(job.salary),
        score: job.score,
        status: outcome.status,
        channel: outcome.channel,
        detail: outcome.detail,
        coverNote,
        ...(outcome.recipientEmail ? { recipientEmail: outcome.recipientEmail } : {}),
        createdAt: nowIso,
        updatedAt: new Date().toISOString(),
      };
      state.applications[job.canonicalUrl] = finalized;
      if (outcome.status === "submitted_webhook" || outcome.status === "submitted_email") {
        sentToday += 1;
        state.dailySends[today] = sentToday;
      } else {
        upsertQueueItem(queue, finalized);
      }
      writeJsonAtomic(config.apply.statePath, state);
      results.push(finalized);
    }

    if (!dryRun) {
      writeJsonAtomic(config.apply.statePath, state);
      writeJsonAtomic(config.apply.queuePath, queue);
    }

    const notice = requestedSend && !config.apply.allowAutoApply
      ? "Safety gate: apply.allowAutoApply is false, so matched jobs were queued locally instead of dispatched."
      : dryRun
        ? "Dry-run mode: no files were written and no applications were sent. Pass --queue to save drafts or --send (with allowAutoApply: true) to dispatch."
        : "";
    if (asJson) {
      console.log(JSON.stringify({ mode: dryRun ? "dry_run" : canAutoSend ? "send" : "queue", notice, processed: results.length, sentToday, dailyCap: config.apply.dailyCap, results, warnings: [...warnings, ...errors] }, null, 2));
      return;
    }
    if (notice) console.log(notice);
    console.log(`Processed ${results.length} role(s) (${dryRun ? "dry-run" : `sent today: ${sentToday}/${config.apply.dailyCap}`}):`);
    for (const r of results) {
      console.log(`- [${r.score}] ${r.company} — ${r.title} (${r.status || r.action}) ${r.detail ? `— ${r.detail}` : ""}\n  ${r.url}`);
    }
    for (const w of [...warnings, ...errors]) console.warn(`WARN: ${w}`);
    return;
  }

  if (command === "status") {
    const state = loadState(config.apply.statePath);
    const queue = loadQueue(config.apply.queuePath);
    const counts = {};
    for (const item of Object.values(state.applications)) {
      counts[item.status] = (counts[item.status] || 0) + 1;
    }
    const today = utcDateKey();
    const summary = {
      sentToday: Number(state.dailySends[today] || 0),
      dailyCap: config.apply.dailyCap,
      queuedCount: queue.items.filter((i) => i.status === "ready_to_submit").length,
      counts,
      recent: Object.values(state.applications).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 15),
    };
    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(`Sent today: ${summary.sentToday}/${summary.dailyCap} | Queued drafts: ${summary.queuedCount}`);
    console.log(`Totals: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
    for (const item of summary.recent) {
      console.log(`- [${item.status}] ${item.company} — ${item.title} (${item.url})`);
    }
    return;
  }

  if (command === "mark") {
    const key = canonicalJobUrl(String(flags.url || ""));
    const status = String(flags.status || "");
    if (!key || !VALID_STATUSES.includes(status)) {
      console.error(`Usage: mark --url <job-url> --status <${VALID_STATUSES.join("|")}> [--notes <text>]`);
      process.exitCode = 1;
      return;
    }
    const state = loadState(config.apply.statePath);
    const queue = loadQueue(config.apply.queuePath);
    const existing = state.applications[key];
    if (!existing) {
      console.error(`No tracked application found for ${key}`);
      process.exitCode = 1;
      return;
    }
    existing.status = status;
    existing.updatedAt = new Date().toISOString();
    if (typeof flags.notes === "string") existing.notes = sanitizeUntrustedText(flags.notes, 1000);
    const qItem = queue.items.find((i) => i.canonicalUrl === key);
    if (qItem) {
      qItem.status = status;
      qItem.updatedAt = existing.updatedAt;
      if (existing.notes !== undefined) qItem.notes = existing.notes;
    }
    writeJsonAtomic(config.apply.statePath, state);
    writeJsonAtomic(config.apply.queuePath, queue);
    console.log(asJson ? JSON.stringify(existing, null, 2) : `Updated ${existing.company} — ${existing.title} -> ${status}`);
    return;
  }

  if (command === "print-schedule") {
    const snippets = scheduleSnippets(configPath, config.schedule);
    if (asJson) {
      console.log(JSON.stringify(snippets, null, 2));
      return;
    }
    console.log(`Cron (${config.schedule.cadence} at ${config.schedule.time} ${config.schedule.timezone}):\n  ${snippets.cron}`);
    console.log(`\nWindows Task Scheduler (PowerShell):\n  ${snippets.windowsTaskScheduler}`);
    console.log(`\nNote: ${snippets.note}`);
    return;
  }

  console.error(`Unknown command '${command}'. Run with 'help' for usage.`);
  process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
