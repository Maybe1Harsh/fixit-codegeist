# Forge Hello World

This project contains a Forge app written in Javascript that displays `Hello World!` in a Jira Service Management Queue Page. 

See [developer.atlassian.com/platform/forge/](https://developer.atlassian.com/platform/forge) for documentation and tutorials explaining Forge.

## Requirements

See [Set up Forge](https://developer.atlassian.com/platform/forge/set-up-forge/) for instructions to get set up.

## Quick start

- Modify your app frontend by editing the `src/frontend/index.jsx` file.

- Modify your app backend by editing the `src/resolvers/index.js` file to define resolver functions. See [Forge resolvers](https://developer.atlassian.com/platform/forge/runtime-reference/custom-ui-resolver/) for documentation on resolver functions.

- Build and deploy your app by running:
```
forge deploy
```

- Install your app in an Atlassian site by running:
```
forge install
```

- Develop your app by running `forge tunnel` to proxy invocations locally:
```
forge tunnel
```

### Notes
- Use the `forge deploy` command when you want to persist code changes.
- Use the `forge install` command when you want to install the app on a new site.
- Once the app is installed on a site, the site picks up the new app changes you deploy without needing to rerun the install command.

## Try It in 3 Minutes

### Path A — No Install (Live Demo)
1. Open a live demo report link on your phone or browser (e.g., `Hostel B RO purifier` or `Lab 3 Wi-Fi router`).
2. Pick a symptom, optionally attach a photo, and submit.
3. Open the same link in a second or incognito tab to confirm duplicate collapsing.

### Path B — Install via Distribution Link
1. Open the production distribution link and install `fixit-codegeist` on a site with Jira Service Management (requires Site Admin).
2. Open `fixit-codegeist` from your JSM project sidebar and click **Quick Setup**.
3. Open **Print sticker** or **Copy report link** on any asset and submit a test report.

### Troubleshooting
- **Needs Site Admin:** Confirm you have Site Admin access on the target Atlassian site before installing.
- **JSM must be on the site:** The app targets Jira Service Management service desks; Jira Software-only sites will not expose a service desk.
- **Create a service project first:** If Quick Setup reports no JSM project, create one under **Projects -> Create project -> Service Management**, then click **Quick Setup** again.