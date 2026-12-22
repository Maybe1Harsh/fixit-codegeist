Fix It: scan, report, fixed

Scan a QR code on anything broken. Report it in 10 seconds with a photo, no account needed. Duplicate reports collapse into one ticket. The reporter sees live status.

Fix It is a Forge app for Jira Service Management with a Rovo technician agent, built for the Atlassian Codegeist 2026 hackathon (category: Apps for Business Teams, bonus: Best Agents).

The problem

Every hostel, lab and office has an "out of order" sign on something. A broken RO purifier gets reported by 20 people across five WhatsApp groups, or by nobody. The maintenance team gets duplicates and noise, and reporters never hear back.

What Fix It does
Zero-login reporting. Anyone with a phone scans the QR sticker on the asset, writes one line, optionally adds a photo, and submits. No Atlassian account needed.
Duplicate collapsing. Reports on the same open asset do not create new tickets. They add a comment, the photo and a unique-reporter count to the existing ticket. Two simultaneous scans still produce exactly one ticket (atomic claim in Forge KVS).
Automatic priority escalation. More unique reporters means higher priority. Safety categories (electrical, fire, water leak) escalate one level extra. Every escalation adds an internal comment explaining why.
Live status page. Reporters see Reported, Assigned, In progress or Fixed, plus how many people reported the same problem. A button shares the status on WhatsApp.
Rovo technician agent. Fix It Technician Copilot reads a ticket through the get-fixit-ticket action and returns category, urgency and troubleshooting checks for the technician.
One-click admin. A single admin screen: Quick Setup, an asset list with Print sticker and Copy report link, and a 3-field Add asset form. Advanced settings are collapsed.
Campus-ready. Presets for RO purifier, mess, lift, fan or AC, Wi-Fi, washroom, inverter or generator, printer and projector. Printable A6 stickers carry English and Hindi call-to-action lines.
Try it in 3 minutes (for judges)
Path A: no install (reporter experience)
Open a live demo report link on your phone or laptop:
Hostel B RO purifier: <LIVE_DEMO_LINK_1>
Lab 3 Wi-Fi router: <LIVE_DEMO_LINK_2>
Pick a symptom, optionally attach a photo, and submit.
Open the same link in a second browser or an incognito tab and submit again. The ticket count goes up, and no second ticket is created.
Path B: install on your own site (technician and admin experience)
Open the install link: <INSTALL_LINK>. Your site needs Jira Service Management and you need Site Admin access.
Open a service project, then open fixit-codegeist from the project sidebar.
Click Quick Setup. It picks your service project and loads five demo campus assets.
Click Print sticker or Copy report link on any asset and submit a test report.
Open the created ticket. To try the agent, open Rovo chat, select Fix It Technician Copilot, and ask it to triage the ticket. Rovo must be enabled on your site.
Troubleshooting
Needs Site Admin. Confirm you have Site Admin access on the Atlassian site before installing.
JSM must be on the site. Jira Software-only sites have no service desk.
Create a service project first. If Quick Setup finds no project, go to Projects, Create project, Service management, then click Quick Setup again.
Rovo agent not visible. Rovo chat is not available on every free developer site. Use a Rovo-enabled site.
How it works
Phone scan -> public URL (Forge web trigger + HMAC-signed token) -> report form
Form POST  -> web trigger function:
  1. verify token (HMAC-SHA256) -> asset id
  2. rate limit by token
  3. atomic claim in Forge KVS (FAIL_IF_EXISTS)
  4a. no open ticket -> create JSM request (as app), save open:<assetId>
  4b. open ticket    -> add comment + photo, add unique reporter, escalate priority
  5. return friendly status
Admin UI (Forge UI Kit queue page): Quick Setup, assets, sticker and link buttons
Rovo agent + action: fixit-agent -> get-fixit-ticket

Security: each QR carries an asset id and a signed token. The secret is an encrypted Forge variable, requests are rate limited per token, text is escaped, and uploads are limited to images of bounded size. No personal data is collected by default.

Forge modules used: webtrigger, function, jiraServiceManagement:queuePage, rovo:agent, action, Forge KVS (@forge/kvs), @forge/api.

Real-world use

Fix It fits places with a maintenance or estate team and no easy way to receive reports: college hostels, labs and libraries, offices and coworking spaces, housing societies, schools. Reporters need nothing. Staff need Jira Service Management access.

Development

Requirements: Node.js 22 or 24 (LTS), the Forge CLI, and an Atlassian developer site with Jira Service Management. See Set up Forge.

bash
npm install -g @forge/cli
forge login
npm install
forge variables set --encrypt TOKEN_SECRET <a long random string>
forge deploy
forge install
forge tunnel        # optional: local development

Notes:

Run forge deploy to persist code changes. Run forge install to add the app to a new site.
DEMO_MODE must stay off in production. Demo data is only created by the admin Quick Setup button.
Project layout: web trigger handler in src/index.js, admin UI in src/frontend/index.jsx, resolvers in src/resolvers/index.js.
Roadmap
Stalled-report watchdog: flag tickets with no technician action and mark them Delayed.
Notify reporters when a ticket is fixed.
Analytics: reports, duplicates avoided and time to fix per asset.
Links
Source: https://github.com/Maybe1Harsh/fixit-codegeist
Forge documentation: https://developer.atlassian.com/platform/forge/

- **`fixit-codegeist` not visible in the sidebar.** In your service project, click the `...` menu next to **Queues**, toggle **Queues as tabs** OFF, and refresh the page.
