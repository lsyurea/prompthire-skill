# Configuration Schema & Environment Variables

Default config path: `~/.config/prompthire/config.json` (override with `--config <path>` or `PROMPTHIRE_CONFIG`, or set `PROMPTHIRE_HOME` to change the base directory).

Keep `config.json`, `state.json`, `queue.json`, and resume files outside git repositories.

## Top-Level Structure

```json
{
  "version": 1,
  "candidate": {},
  "filters": {},
  "schedule": {},
  "apply": {}
}
```

### `candidate`

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `fullName` | `string` | Recommended | Included in cover notes, webhook payloads, and email subjects (max 120 chars). |
| `email` | `string` | Recommended | Used as `reply_to` for email dispatch and in webhook payload. |
| `phone` | `string` | Optional | Forwarded in webhook payload (max 40 chars). |
| `linkedinUrl` | `string` | Optional | Must be `http://` or `https://`. |
| `portfolioUrl` | `string` | Optional | Must be `http://` or `https://`. |
| `workAuthorization` | `string` | Optional | Included in cover notes and webhook payload (max 120 chars). |
| `resumePath` | `string` | For `--send` | Local `.pdf`, `.docx`, `.txt`, or `.md` file, max `2 MB`. Relative paths resolve against the config file directory. |
| `resumeTextPath` | `string` | Optional | Plain-text (`.txt` / `.md`) sidecar used for keyword overlap scoring and cover-note skill matching when `resumePath` is a PDF or DOCX. |

### `filters`

Aligned with PromptHire's `AlertPreferences` schema (`lib/preferences.ts`):

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `companies` | `Company[]` | `[]` | Array of `{ name, url?, ats?, boardToken?, workday?, oracleHcm?, locations? }`. Pasting a supported careers `url` auto-detects the ATS board. |
| `onlyFollowedCompanies` | `boolean` | `true` | Kept for PromptHire compatibility; standalone mode polls the configured `companies` list. |
| `jobTitles` | `string[]` | Required | Target roles (non-empty). Supports aliases (`SWE` → `Software Engineer`, `MLE` → `Machine Learning Engineer`, `SRE` → `Site Reliability Engineer`, `DS` → `Data Scientist`, `DE` → `Data Engineer`, `PM` → `Product Manager`). |
| `locations` | `string[]` | `[]` | Preferred locations (aliases: `SG` → `Singapore`, `KL` → `Kuala Lumpur`, `NYC` → `New York`, `SF` → `San Francisco`). Empty means any location. |
| `workplaces` | `string[]` | `[]` | Subset of `["remote", "hybrid", "onsite"]`. Empty means any workplace. |
| `experienceLevels` | `string[]` | `["any"]` | Subset of `["entry", "junior", "mid", "senior", "any"]`. |
| `minSalary` | `number \| object` | Omitted | Either a number in monthly SGD (PromptHire format, e.g. `10000`) or `{ amount, currency, period }` where `period` is `"hourly"`, `"daily"`, `"monthly"`, or `"yearly"`. |
| `includeUnlistedSalary` | `boolean` | `false` | When `minSalary` is set, allow postings that omit salary information. |
| `keywords` | `string[]` | `[]` | Up to 10 terms; every keyword must appear in the posting title, location, or description. |
| `exclude` | `string[]` | `[]` | Up to 30 company names or title/snippet terms to skip. |
| `maxAgeDays` | `integer` | `30` | Maximum posting age in days (`1`–`180`). Postings with no date are kept. |

### `schedule`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `cadence` | `"daily" \| "weekdays" \| "weekly"` | `"daily"` | Controls the schedule snippets emitted by `print-schedule`. |
| `time` | `"HH:MM"` | `"09:00"` | 24-hour local run time used in schedule snippets. |
| `timezone` | `string` | `"UTC"` | Informational timezone label. |

### `apply`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `allowAutoApply` | `boolean` | `false` | Must be explicitly set to `true` before `apply --send` will dispatch externally. |
| `mode` | `"draft_queue" \| "webhook" \| "email"` | `"draft_queue"` | Primary channel. `webhook` and `email` fall back cleanly to `draft_queue` when unconfigured, ineligible, or failing. |
| `webhookUrlEnv` | `string` | `"PROMPTHIRE_APPLY_WEBHOOK_URL"` | Env var holding the public `https://` webhook URL. |
| `webhookSecretEnv` | `string` | `"PROMPTHIRE_APPLY_WEBHOOK_SECRET"` | Optional env var holding the HMAC-SHA256 signing secret (`x-prompthire-signature: sha256=...`). |
| `webhookUrl` | `string` | Omitted | Optional direct public `https://` URL (env var preferred). Rejects private/internal addresses. |
| `resendApiKeyEnv` | `string` | `"RESEND_API_KEY"` | Env var holding a Resend API key (used only in `email` mode). |
| `resendFromEmailEnv` | `string` | `"RESEND_FROM_EMAIL"` | Env var holding a verified sender email address (used only in `email` mode). |
| `maxApplicationsPerRun` | `integer` | `5` | Hard cap per invocation (`1`–`25`). |
| `dailyCap` | `integer` | `10` | Hard UTC-day send cap tracked in `state.json` (`1`–`50`). |
| `minMatchScore` | `integer` | `50` | Minimum 0–100 score required to queue or send. |
| `statePath` | `string` | `./state.json` | Deduplication & history file (relative to config directory). |
| `queuePath` | `string` | `./queue.json` | Draft & assisted-apply queue file (relative to config directory). |
| `coverNoteTemplate` | `string` | `""` | Optional plain-text template supporting `{{company}}`, `{{title}}`, `{{location}}`, `{{fullName}}`, `{{skills}}`, `{{workAuthorization}}`. |

## Environment Variables

Export secrets in your shell profile or secret manager — never store raw keys inside `config.json`:

```bash
export PROMPTHIRE_APPLY_WEBHOOK_URL="https://your-worker.example.com/apply"
export PROMPTHIRE_APPLY_WEBHOOK_SECRET="<random-secret>"
export RESEND_API_KEY="<resend-key>"
export RESEND_FROM_EMAIL="applications@your-verified-domain.com"
```

## PromptHire Webhook Payload Compatibility

When `mode: "webhook"` dispatches an application, the JSON POST body matches PromptHire's `dispatchJobApplication` contract:

```json
{
  "event": "job_apply",
  "requestedAt": "2026-12-23T01:30:00.000Z",
  "candidate": {
    "fullName": "Alex Tan",
    "email": "alex.tan@example.com",
    "phone": "",
    "linkedinUrl": "https://www.linkedin.com/in/example",
    "portfolioUrl": "https://example.com",
    "workAuthorization": "Authorized to work in Singapore"
  },
  "resume": {
    "fileName": "resume.pdf",
    "mimeType": "application/pdf",
    "sizeBytes": 102400,
    "text": "...",
    "base64": "..."
  },
  "job": {
    "title": "Software Engineer",
    "company": "Stripe",
    "location": "Singapore",
    "url": "https://boards.greenhouse.io/stripe/jobs/12345",
    "canonicalUrl": "https://boards.greenhouse.io/stripe/jobs/12345",
    "source": "boards.greenhouse.io",
    "salary": "SGD 12,000 - 16,000/mo",
    "snippet": "..."
  },
  "coverNote": "..."
}
```

Headers sent:
- `Content-Type: application/json`
- `User-Agent: PromptHire-Skill/1.0`
- `x-prompthire-signature: sha256=<hex>` (only when `webhookSecretEnv` is set)

## Application Status Lifecycle

Matches PromptHire's status enum:
- `ready_to_submit` — queued with a tailored draft cover note for manual submission (or fallback after failed webhook/email)
- `submitted_webhook` — dispatched to your HTTPS webhook receiver
- `submitted_email` — emailed via Resend to a hiring inbox found in the posting
- `submitted_manual` — marked submitted by the user after applying in the browser
- `dismissed` — skipped by the user
- `interviewing` / `offer` / `rejected` — pipeline stages set via `mark`
