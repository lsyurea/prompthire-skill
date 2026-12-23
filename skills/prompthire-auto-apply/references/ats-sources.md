# Supported Public ATS Sources

`prompthire.mjs` only queries documented, public JSON job-board APIs. It never scrapes login-gated pages, runs headless browsers, or attempts to solve or bypass CAPTCHAs or anti-bot challenges.

| ATS | Accepted Career URL Examples | Public JSON Endpoint | Structured Salary? |
| --- | --- | --- | --- |
| **Greenhouse** | `https://boards.greenhouse.io/<token>`, `https://job-boards.greenhouse.io/<token>`, `https://boards.eu.greenhouse.io/<token>`, `https://boards.greenhouse.io/embed/job_board?for=<token>` | `GET https://boards-api.greenhouse.io/v1/boards/<token>/jobs?content=true` | Yes (`pay_input_ranges`) + text fallback |
| **Ashby** | `https://jobs.ashbyhq.com/<token>` | `GET https://api.ashbyhq.com/posting-api/job-board/<token>?includeCompensation=true` | Yes (`compensation`) + text fallback |
| **Lever** | `https://jobs.lever.co/<token>`, `https://jobs.eu.lever.co/<token>` | `GET https://api.(eu.)lever.co/v0/postings/<token>?mode=json` | Yes (`salaryRange`) + text fallback |
| **Workday** | `https://<tenant>.wd5.myworkdayjobs.com/<site>` or `.../en-US/<site>` | `POST https://<host>/wday/cxs/<tenant>/<site>/jobs` | Text fallback only |
| **SmartRecruiters** | `https://jobs.smartrecruiters.com/<token>` | `GET https://api.smartrecruiters.com/v1/companies/<token>/postings` | Not in list endpoint |
| **Oracle Cloud HCM** | `https://<host>/hcmUI/CandidateExperience/en/sites/<siteNumber>/requisitions` | `GET https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitions?...` | Not in list endpoint |

## Explicit ATS Override

If a company uses a custom domain fronting a supported ATS, specify `ats` and `boardToken` (or `workday` / `oracleHcm`) directly in `filters.companies`:

```json
{
  "name": "Acme Corp",
  "ats": "greenhouse",
  "boardToken": "acmecorp"
}
```

```json
{
  "name": "Example Bank",
  "ats": "workday",
  "workday": {
    "host": "example.wd1.myworkdayjobs.com",
    "tenant": "example",
    "site": "External_Careers"
  }
}
```

## Notes & Limitations

- **Unsupported portals (`portal_only`):** Companies whose careers sites use proprietary portals, LinkedIn Easy Apply, Singpass, or authentication walls are skipped cleanly during API polling with a warning; add them to a manual checklist or use an official webhook integration.
- **Workday & Oracle pagination:** `scan` reads up to 5 pages of Workday (20 postings/page) with polite spacing and up to 4 pages of Oracle HCM (25 postings/page), retrying HTTP `429` once after honoring `Retry-After` (capped safely).
- **Salary filtering:** SmartRecruiters and Oracle HCM list endpoints usually omit salaries; set `includeUnlistedSalary: true` if you want those roles included when `minSalary` is configured.
- **Direct hiring emails:** Only `Greenhouse`, `Ashby`, and `Lever` return full descriptions where hiring emails (`careers@...`, `talent@...`) may appear; addresses like `noreply@`, `accommodations@`, `eeo@`, `privacy@`, `legal@`, and `dpo@` are automatically rejected.
