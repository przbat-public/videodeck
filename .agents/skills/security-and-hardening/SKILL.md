---
name: security-and-hardening
description: "Turns the videodeck security invariants into an audit workflow: threat model first, boundary validation, OWASP checks mapped to this app, dependency triage and secrets hygiene. Use when touching routes, config, yt-dlp arguments, outbound fetches, file paths or dependencies."
user-invocable: true
---

# Security and Hardening

> Adapted from [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) (MIT), rewritten for videodeck conventions.

## Overview

Security work starts with the threat model, not with a checklist. This app
fetches remote content, runs a downloader with user-shaped arguments and
indexes attacker-influenced text; every change to those paths gets checked
against the invariants in `AGENTS.md`. The checklist at
`../../references/security-checklist.md` holds the pre-commit items.

## When to Use

- New or changed routes, middleware or config
- Anything near yt-dlp arguments, queue jobs or folder paths
- New outbound network calls
- Dependency additions or upgrades
- Anything that reads `server/.env` values

## Threat model first

Name what the change trusts and what can reach it:

1. **Network requests in.** The server binds loopback by default (`HOST`).
   The Host-header allowlist (`ALLOWED_HOSTS` in `server/src/env.ts`,
   applied in `server/src/app.ts`) blocks DNS rebinding; extra hosts are
   opt-in. A remote client also needs the API token when
   `REQUIRE_API_TOKEN` is on (`server/src/config.ts`).
2. **User-shaped URLs.** No user-controlled URL goes straight to `fetch`.
   Channel URLs are validated as YouTube channel URLs before yt-dlp sees
   them: `isYoutubeChannelUrl` in `shared/youtube.ts` when a config is
   saved, and `toChannelUrl` in `server/src/routes/folder/playlist.ts`
   again right before the channel's playlist is fetched. That second check
   also rebuilds the URL from its host and path alone, and yt-dlp gets the
   rebuilt copy, because Python's URL parser can read the original text as
   another host. Internal and loopback targets stay blocked.
3. **User-shaped yt-dlp arguments.** A folder config's `extraArgs` may hold
   only the exact flag names in `ALLOWED_EXTRA_ARGS`
   (`server/src/services/folderConfig.ts`), each with a value of a checked
   shape. Anything else is refused when the config is saved, dropped
   together with its value when a hand-edited `config.json` is read, and
   refused once more right before yt-dlp starts. Every download, metadata
   update, repair and channel listing also adds `--ignore-config`, so
   yt-dlp reads no configuration file of its own. A flag joins the list only
   if it runs no command, reads no file and fetches no code. `--js-runtimes`,
   `--remote-components` and `--plugin-dirs` stay out (the last loads Python
   plugin code from a folder). yt-dlp solves YouTube's JavaScript
   challenges in deno, which it starts with no permissions, and that
   sandbox holds only while yt-dlp runs the deno and the solver scripts the
   image pins. The first flag would swap in another runtime, the second
   would download the solver code.
4. **Untrusted text in and out.** Video titles, descriptions, comments and
   transcripts are attacker-influenced data, parsed with zod
   (`shared/schemas.ts`) and rendered by React, which escapes output. Any
   new `dangerouslySetInnerHTML` needs a written reason.
5. **LLM output.** Model responses (OpenAI or DeepSeek, through the OpenAI
   SDK) are data, not instructions: the summary is the first choice's text,
   read defensively (`completion.choices[0]?.message?.content` in
   `server/src/services/summaryService.ts`) and stored as plain text, never
   run or used as configuration. Video text that reaches the prompt is
   treated as prompt content, never as configuration.

How the server answers a request to `/api`: the Host check runs in
`server/src/app.ts`, the rest in `server/src/routes/http.ts`. The trusted
list holds localhost and 127.0.0.1 on the dev client ports 3000, 4173 and
5173, the origins in `CORS_ORIGINS`, and Chrome extensions (only those in
`EXTENSION_ORIGINS` when it is set). The address the browser used is the
`X-Forwarded-Host` the bundled nginx sets, counted only for a loopback or
`ALLOWED_HOSTS` name. A request without that header uses its `Host`, and one
whose forwarded name is not trusted has no address to match.

```mermaid
flowchart TD
  request["Request to /api"] --> host{"Host header loopback or in ALLOWED_HOSTS?"}
  host -->|no| refused["403 Forbidden"]
  host -->|"yes, or no Host header"| site{"Sec-Fetch-Site header?"}
  site -->|"cross-site"| refused
  site -->|"same-site"| listed{"Origin on the trusted list?"}
  site -->|"same-origin, or the value none"| token{"API token configured?"}
  site -->|"no header: plain HTTP to a non-loopback address, or curl"| origin{"Origin header?"}
  listed -->|no| refused
  listed -->|yes| token
  origin -->|"none: curl, a link, an image"| token
  origin -->|"trusted, the address the browser used, or an ALLOWED_HOSTS host"| token
  origin -->|"null, unreadable or any other"| refused
  token -->|"yes, and the request carries it"| allowed["Request goes on"]
  token -->|"no, and REQUIRE_API_TOKEN is off"| allowed
  token -->|"wrong or missing token, or REQUIRE_API_TOKEN on with no token set"| unauthorized["401 Unauthorized"]
```

## Boundary rules (no exceptions)

- **Always:** validate at the boundary with zod, never `as`-cast network
  data; keep secrets in `server/.env` only; keep the Host allowlist and
  the yt-dlp argument allowlist intact.
- **Ask first:** widening `ALLOWED_HOSTS` or `ALLOWED_EXTRA_ARGS`, adding an
  outbound fetch target, any new dependency, any change to auth or to the
  Cross-Origin Resource Sharing (CORS) rules (`server/src/routes/http.ts`).
- **Never:** pass user-controlled URLs to `fetch` or a shell, commit real
  `server/.env` values, add a flag to `ALLOWED_EXTRA_ARGS` without a test
  that tries the attack it could let back in, drop `--ignore-config`, log
  secrets or API tokens.

## OWASP checks mapped to this app

- **Injection.** Command injection surface is yt-dlp arguments: the
  downloader runs with an argument list, never a shell string, and nothing
  outside `ALLOWED_EXTRA_ARGS` reaches that list. SQL injection does
  not apply (Elasticsearch queries are structured). Watch for path
  traversal on folder paths: they must resolve inside the configured
  videos root.
- **Broken authentication.** The API token comparison
  (`tokenMatches` in `server/src/routes/http.ts`) uses a constant-time
  check. New routes pick the auth middleware; do not hand-roll checks.
- **XSS.** React escaping plus the i18n catalogs cover the client. The
  Chrome extension inserts content into YouTube pages; keep its DOM writes
  limited to its own containers.
- **Broken access control.** Any route that writes files or enqueues jobs
  must validate the folder path against the allowed list
  (`requireAllowedFolder` in `server/src/routes/folder/guards.ts`). The
  comparison itself is `findConfiguredFolder` in
  `server/src/utils/videoPathUtils.ts`. Two other places decide through the
  same function: the file route that serves video bytes
  (`server/src/routes/videos/files.ts`) and the lookup of one video in
  Elasticsearch (`trustedVideo` in `server/src/services/elasticsearch/search.ts`),
  which drops a hit that points outside the configured folders.
- **Security misconfiguration.** Defaults stay safe: loopback host, token
  optional only when self-hosting deliberately, CORS origins opt-in.
- **SSRF.** Covered by the threat model above; new outbound calls reuse
  the existing validation or add one, never `fetch(url)` raw.
- **Sensitive data exposure.** No tokens in logs; the request logger
  prints route, status and id, not bodies. Queue state and `.env` stay out
  of git (both git-ignored).

## Dependency triage

CI runs `pnpm audit` (moderate+), `dependency-review` and the OSV scanner.
A local finding goes: read the advisory, check whether the vulnerable path
is reachable, then patch, upgrade one package at a time (see
`code-review-and-quality` for upgrade discipline), or document the hold.
Review the `pnpm-lock.yaml` diff on every upgrade.

## Secrets management

- Values live only in `server/.env` (git-ignored); templates go in
  `server/.env.example`.
- Never copy a real token into a test, a fixture, a log or a PR body.
- If a real secret lands in git, treat it as compromised: rotate it, then
  scrub history. Do not just delete the file.

## Rationalizations

| Rationalization | Reality |
| --- | --- |
| "It is a local tool, no one can reach it" | LAN deployments and rebinding attacks reach it anyway. |
| "One extra fetch is fine" | Unvalidated outbound calls are how SSRF starts. |
| "The flag is harmless here" | yt-dlp's option parser can turn a harmless-looking entry into another flag: `--alias` defines new options, short options bundle (`-ia` is `-i` plus `-a`), and any unambiguous prefix of a long option counts as that option. The allowlist takes exact names only. |
| "I will rotate the token later" | A leaked secret is live until rotated. |

## Red Flags

- `fetch(userInput)` or shell string building with user input
- A new `ALLOWED_EXTRA_ARGS` entry without a test, or a yt-dlp run for a download, metadata update, repair or channel listing without `--ignore-config`
- A real token or password in a diff
- A new route without auth or folder-path validation
- A dependency bump with an unreviewed lockfile diff

## Verification

- [ ] Threat model section completed for the change
- [ ] Boundaries validate input (zod, allowlists) at the entry point
- [ ] No secrets in the diff; `git status` shows no unexpected files
- [ ] `pnpm audit` clean or findings triaged
- [ ] Full gate one-liner green
