# PromptHire Auto-Apply Agent Skill

A portable Agent Skill (`SKILL.md`) plus a zero-dependency Node.js helper script (`prompthire.mjs`) that lets **Antigravity, Claude Code, Codex, Cursor, Windsurf, Gemini CLI, or GitHub Copilot** help users configure scheduled job monitoring and safe, resume-based job applications across public company ATS boards — matching PromptHire's alert preferences, application status lifecycle, and webhook payload schema.

## Install

### Option 1: One-command CLI install (`npx skills`)

Works across Antigravity, Claude Code, Cursor, Codex, Windsurf, Gemini CLI, and Copilot:

```bash
npx skills add lsyurea/prompthire-skill --skill prompthire-auto-apply
```

### Option 2: Install via prompt inside your AI CLI

Paste this directly into your coding agent:

> Install the PromptHire Auto-Apply skill by running `npx skills add lsyurea/prompthire-skill --skill prompthire-auto-apply`, then load it and help me set up my job application config.

## Quickstart (CLI)

Requires **Node.js 20+** (zero npm packages required).

```bash
# 1. Create a starter local config (default: ~/.config/prompthire/config.json)
node skills/prompthire-auto-apply/scripts/prompthire.mjs init

# 2. Edit the config with your resume path, target companies, job titles, locations & salary floor, then validate
node skills/prompthire-auto-apply/scripts/prompthire.mjs validate

# 3. Scan configured public ATS boards and preview ranked matches (read-only)
node skills/prompthire-auto-apply/scripts/prompthire.mjs scan

# 4. Preview applications (dry-run is the default — nothing is sent or written)
node skills/prompthire-auto-apply/scripts/prompthire.mjs apply

# 5. Save matched roles + tailored cover notes to your local draft queue
node skills/prompthire-auto-apply/scripts/prompthire.mjs apply --queue

# 6. Opt-in dispatch (requires apply.allowAutoApply: true in config)
node skills/prompthire-auto-apply/scripts/prompthire.mjs apply --send

# 7. Track application outcomes and print schedule snippets (cron / Task Scheduler / /schedule)
node skills/prompthire-auto-apply/scripts/prompthire.mjs status
node skills/prompthire-auto-apply/scripts/prompthire.mjs print-schedule
```

## Supported Public ATS Boards

Paste any supported careers URL into `filters.companies[].url` — the script detects the board automatically:

- **Greenhouse** (`boards.greenhouse.io/<token>`, `job-boards.greenhouse.io/<token>`, EU boards, or API URL)
- **Ashby** (`jobs.ashbyhq.com/<token>` or posting API URL)
- **Lever** (`jobs.lever.co/<token>`, `jobs.eu.lever.co/<token>`, or API URL)
- **Workday** (`https://<tenant>.wdX.myworkdayjobs.com/<site>`)
- **SmartRecruiters** (`jobs.smartrecruiters.com/<token>` or API URL)
- **Oracle Cloud HCM** (`https://<host>/hcmUI/CandidateExperience/en/sites/<siteNumber>/...`)

Portals requiring interactive login, SSO, Singpass, or CAPTCHA are never bypassed or scraped — matching roles are queued locally as `ready_to_submit` with a tailored draft cover note and direct link.

## Safety, Security & Privacy

- **Dry-run & draft queue by default:** `apply.allowAutoApply` defaults to `false` and `apply.mode` defaults to `"draft_queue"`. Running `apply` with no flags makes zero writes and sends zero applications.
- **No CAPTCHA / anti-bot / auth bypass:** Only official public JSON ATS endpoints are queried. No browser automation or credential harvesting is performed.
- **No secrets in config or git:** Webhook URLs, HMAC signing secrets, and Resend API keys are read from environment variables referenced by name (`webhookUrlEnv`, `webhookSecretEnv`, `resendApiKeyEnv`, `resendFromEmailEnv`). `validate` flags accidental raw secrets.
- **SSRF-hardened webhook dispatch:** Outbound HTTPS webhooks block private/loopback/link-local/CGNAT/metadata IP ranges (both literal and post-DNS resolution), internal hostnames (`.local`, `.internal`, `.localhost`, `.goog`), and HTTP redirects (`redirect: "error"`).
- **Safe recruiter email extraction:** Filters out `noreply@`, `accommodations@`, `eeo@`, `privacy@`, `legal@`, `dpo@`, and addresses surrounded by accommodation/EEO/GDPR notices before considering email dispatch.
- **Reserve-before-send deduplication & caps:** Canonical job URLs are reserved in `state.json` before dispatch to prevent duplicate applications, bounded by `maxApplicationsPerRun` and `dailyCap`.
- **Prompt-injection hardened:** External job titles, locations, and descriptions are stripped of ASCII control, zero-width, and Unicode bidi override characters and treated strictly as untrusted data.
- **PromptHire schema compatible:** Preference fields (`jobTitles`, `locations`, `workplaces`, `experienceLevels`, `minSalary`, `includeUnlistedSalary`, `keywords`, `exclude`, `onlyFollowedCompanies`, `cadence`), statuses (`submitted_webhook`, `submitted_email`, `ready_to_submit`, `submitted_manual`, `dismissed`, `interviewing`, `offer`, `rejected`), and the webhook payload (`event: "job_apply"`, `x-prompthire-signature: sha256=...`) match [PromptHire](https://github.com/lsyurea/PromptHire).

## Running Tests

```bash
node --test skills/prompthire-auto-apply/tests/prompthire.test.mjs
```

## Documentation

- [Skill instructions (`SKILL.md`)](skills/prompthire-auto-apply/SKILL.md)
- [Config schema & environment variables](skills/prompthire-auto-apply/references/config-schema.md)
- [Supported ATS boards](skills/prompthire-auto-apply/references/ats-sources.md)
- [Example config](skills/prompthire-auto-apply/examples/config.example.json)

## License

[MIT](LICENSE)
