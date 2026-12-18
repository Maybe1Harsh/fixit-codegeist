import crypto from 'crypto';
import QRCode from 'qrcode';
import api, { route, webTrigger } from '@forge/api';
import { kvs } from '@forge/kvs';
export { handler } from './resolvers';

const SECRET = process.env.TOKEN_SECRET || 'dev-fallback-secret';

export function signAsset(assetId) {
  return crypto.createHmac('sha256', SECRET).update(String(assetId)).digest('hex').slice(0, 16);
}

function verifySig(assetId, sig) {
  if (!assetId || !sig || typeof sig !== 'string') return false;
  const expected = signAsset(assetId);
  if (sig.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function esc(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function computePriority(count, category) {
  const levels = ['Medium', 'High', 'Highest'];
  let idx = count >= 6 ? 2 : count >= 3 ? 1 : 0;
  const isSafety = ['electrical', 'fire', 'water_leak'].includes((category || '').toLowerCase());
  if (isSafety && idx < 2) idx += 1;
  return { priority: levels[idx], isSafety };
}

function friendlyStatus(jiraStatus, updatedAt = null) {
  const s = (jiraStatus || '').toLowerCase();
  let stepIndex = 0;
  let label = 'Reported';
  let closed = false;

  if (s.includes('done') || s.includes('resolved') || s.includes('closed')) {
    stepIndex = 3;
    label = 'Fixed';
    closed = true;
  } else if (s.includes('progress')) {
    stepIndex = 2;
    label = 'In progress';
  } else if (s.includes('assigned') || s.includes('pending')) {
    stepIndex = 1;
    label = 'Assigned';
  }

  let delayed = false;
  if (!closed && updatedAt) {
    const ageMs = Date.now() - new Date(updatedAt).getTime();
    if (!Number.isNaN(ageMs) && ageMs > 24 * 60 * 60 * 1000) {
      delayed = true;
    }
  }

  return { label, closed, stepIndex, delayed };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function checkRateLimit(assetId) {
  const minuteBucket = Math.floor(Date.now() / 60000);
  const key = `rl:${assetId}:${minuteBucket}`;
  const current = (await kvs.get(key)) || 0;
  if (current >= 10) return false;
  await kvs.set(key, current + 1);
  return true;
}

async function attachPhoto(issueKey, photoBase64) {
  if (!photoBase64 || !photoBase64.startsWith('data:image/')) return;
  const match = photoBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) return;
  const mime = match[1];
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 4 * 1024 * 1024) return;
  const ext = mime.split('/')[1] || 'jpg';
  const boundary = '----FixItBoundary' + Date.now();
  const header = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="report.${ext}"\r\nContent-Type: ${mime}\r\n\r\n`;
  const footer = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(header), buf, Buffer.from(footer)]);

  await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/attachments`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'X-Atlassian-Token': 'no-check',
      'Content-Type': `multipart/form-data; boundary=${boundary}`
    },
    body
  });
}

async function addInternalComment(issueKey, text) {
  await api.asApp().requestJira(route`/rest/servicedeskapi/request/${issueKey}/comment`, {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: text, public: false })
  });
}

async function getActiveOpenRecord(openKey) {
  const openRec = await kvs.get(openKey);
  if (!openRec || !openRec.issueKey) return null;
  const chk = await api.asApp().requestJira(route`/rest/api/3/issue/${openRec.issueKey}?fields=status,priority,updated`);
  if (!chk.ok) {
    await kvs.delete(openKey);
    return null;
  }
  const chkData = await chk.json();
  const st = friendlyStatus(chkData.fields?.status?.name, chkData.fields?.updated);
  if (st.closed) {
    await kvs.delete(openKey);
    return null;
  }
  return openRec;
}

async function collapseIntoOpenTicket(openKey, openRec, assetId, asset, note, reporterId, photoBase64) {
  const reporters = Array.isArray(openRec.reporterIds) ? openRec.reporterIds : [];
  const alreadyKnownReporter = reporters.includes(reporterId);
  if (!alreadyKnownReporter) reporters.push(reporterId);
  const count = reporters.length;

  const { priority, isSafety } = computePriority(count, asset.category);
  const prevPriority = openRec.priority || 'Medium';

  await addInternalComment(openRec.issueKey, `Additional QR report (Unique reporters: ${count}): "${note}"`);
  await attachPhoto(openRec.issueKey, photoBase64);

  const labels = ['fixit', `asset-${assetId}`, `cat-${asset.category}`];
  const updateFields = { labels };
  if (priority !== prevPriority) {
    updateFields.priority = { name: priority };
  }

  await api.asApp().requestJira(route`/rest/api/3/issue/${openRec.issueKey}`, {
    method: 'PUT',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: updateFields })
  });

  if (priority !== prevPriority) {
    const reason = isSafety
      ? `Escalated to ${priority}: ${count} unique reporters on safety-sensitive category (${asset.category}).`
      : `Escalated to ${priority}: ${count} unique reporters reached threshold.`;
    await addInternalComment(openRec.issueKey, reason);
  }

  const updatedAt = new Date().toISOString();
  openRec.reporterIds = reporters;
  openRec.count = count;
  openRec.priority = priority;
  openRec.updatedAt = updatedAt;
  await kvs.set(openKey, openRec);

  return {
    ok: true,
    collapsed: true,
    issueKey: openRec.issueKey,
    count,
    otherReportersCount: Math.max(1, count - 1),
    priority,
    status: 'Reported',
    updatedAt
  };
}

async function resolveTargetDeskAndRequestType() {
  const cfg = await kvs.get('cfg');
  const sdRes = await api.asApp().requestJira(route`/rest/servicedeskapi/servicedesk`);
  const sdData = await sdRes.json();
  const desks = sdData.values || [];

  let desk = null;
  if (cfg?.projectKey) {
    desk = desks.find(d => d.projectKey === cfg.projectKey);
  }
  if (!desk) {
    desk = desks.find(d => d.projectKey === 'FIX') || desks[0];
  }
  if (!desk) {
    throw new Error('No Jira Service Management project found. Open Fix It Setup in Jira to configure a project.');
  }

  const rtRes = await api.asApp().requestJira(route`/rest/servicedeskapi/servicedesk/${desk.id}/requesttype`);
  const rtData = await rtRes.json();
  const reqTypes = rtData.values || [];

  let reqType = null;
  if (cfg?.projectKey === desk.projectKey && cfg?.requestTypeId) {
    reqType = reqTypes.find(r => String(r.id) === String(cfg.requestTypeId));
  }
  if (!reqType) {
    reqType = reqTypes[0];
  }
  if (!reqType) {
    throw new Error(`No request types found for project ${desk.projectKey}.`);
  }

  return { desk, reqType };
}

async function createNewTicket(openKey, assetId, asset, note, reporterId, photoBase64) {
  const { desk, reqType } = await resolveTargetDeskAndRequestType();

  // Check which portal fields this JSM Request Type actually accepts
  const fieldsRes = await api.asApp().requestJira(
    route`/rest/servicedeskapi/servicedesk/${desk.id}/requesttype/${reqType.id}/field`
  );
  const allowedFieldIds = new Set(['summary']);
  if (fieldsRes.ok) {
    const fieldsData = await fieldsRes.json();
    for (const f of fieldsData.requestTypeFields || []) {
      if (f.fieldId) allowedFieldIds.add(f.fieldId);
    }
  }

  const detailsText = [
    `Asset: ${asset.name} (${assetId})`,
    `Location: ${asset.location}`,
    `Category: ${asset.category}`,
    `Reported note: ${note}`
  ].join('\n');

  const requestFieldValues = {
    summary: `[${asset.name}] ${note}`
  };
  if (allowedFieldIds.has('description')) {
    requestFieldValues.description = detailsText;
  }

  const createRes = await api.asApp().requestJira(route`/rest/servicedeskapi/request`, {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      serviceDeskId: desk.id,
      requestTypeId: reqType.id,
      requestFieldValues
    })
  });
  const ticket = await createRes.json();
  if (!createRes.ok) {
    const detail = ticket.errorMessage || (ticket.errors && Object.values(ticket.errors).join('; ')) || 'Failed to create JSM request';
    throw new Error(detail);
  }

  const { priority, isSafety } = computePriority(1, asset.category);
  const issueFields = {
    priority: { name: priority },
    labels: ['fixit', `asset-${assetId}`, `cat-${asset.category}`]
  };

  // If the JSM portal form hid 'description', set it directly via the Jira Issue API
  if (!allowedFieldIds.has('description')) {
    issueFields.description = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: detailsText }]
        }
      ]
    };
  }

  await api.asApp().requestJira(route`/rest/api/3/issue/${ticket.issueKey}`, {
    method: 'PUT',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: issueFields })
  });

  if (isSafety) {
    await addInternalComment(ticket.issueKey, `Auto-triaged to ${priority}: safety-sensitive category (${asset.category}).`);
  }

  await attachPhoto(ticket.issueKey, photoBase64);

  const nowIso = new Date().toISOString();
  const newRec = {
    issueKey: ticket.issueKey,
    reporterIds: [reporterId],
    count: 1,
    priority,
    createdAt: nowIso,
    updatedAt: nowIso
  };
  await kvs.set(openKey, newRec);

  return {
    ok: true,
    collapsed: false,
    issueKey: ticket.issueKey,
    count: 1,
    otherReportersCount: 0,
    priority,
    status: 'Reported',
    updatedAt: nowIso
  };
}

function baseStyles() {
  return `
    :root {
      --bg: #F7F8FA;
      --surface: #FFFFFF;
      --surface-subtle: #F1F2F4;
      --text: #172B4D;
      --text-muted: #44546F;
      --border: #DCDFE4;
      --primary: #0C66E4;
      --primary-hover: #0055CC;
      --primary-pressed: #09326C;
      --on-primary: #FFFFFF;
      --success: #1F845A;
      --success-bg: #DCFFF1;
      --warning: #B65C02;
      --warning-bg: #FFF7E6;
      --danger: #C9372C;
      --danger-bg: #FFECEB;
      --shadow: 0 4px 16px rgba(9, 30, 66, 0.08);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #101214;
        --surface: #161A1D;
        --surface-subtle: #1D2125;
        --text: #E2E8F0;
        --text-muted: #9FADBC;
        --border: #2C333A;
        --primary: #579DFF;
        --primary-hover: #85B8FF;
        --primary-pressed: #388BFF;
        --on-primary: #091E42;
        --success: #4BCE97;
        --success-bg: #164B35;
        --warning: #F5CD47;
        --warning-bg: #4A3600;
        --danger: #F87168;
        --danger-bg: #5D1F1A;
        --shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
      }
    }
    * { box-sizing: border-box; }
    html { font-size: 16px; -webkit-text-size-adjust: 100%; }
    body {
      margin: 0;
      padding: 16px;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, Cantarell, "Fira Sans", "Droid Sans", "Helvetica Neue", sans-serif;
      font-size: 16px;
      line-height: 1.5;
      color: var(--text);
      background: var(--bg);
      display: flex;
      justify-content: center;
      align-items: flex-start;
    }
    .shell {
      width: 100%;
      max-width: 480px;
      margin: 8px auto 24px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px;
      box-shadow: var(--shadow);
    }
    .eyebrow {
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--text-muted);
      margin-bottom: 8px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 24px;
      line-height: 1.25;
      font-weight: 700;
      color: var(--text);
    }
    .meta {
      font-size: 16px;
      color: var(--text-muted);
      margin: 0 0 24px;
    }
    .field { margin-bottom: 16px; }
    label {
      display: block;
      font-size: 16px;
      font-weight: 600;
      margin-bottom: 8px;
      color: var(--text);
    }
    input[type="text"] {
      width: 100%;
      min-height: 48px;
      padding: 12px 16px;
      font-size: 16px;
      line-height: 1.4;
      color: var(--text);
      background: var(--surface);
      border: 1.5px solid var(--border);
      border-radius: 8px;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    input[type="text"]:focus,
    button:focus-visible,
    a:focus-visible {
      outline: 3px solid var(--primary);
      outline-offset: 2px;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 8px;
    }
    .chip {
      min-height: 48px;
      padding: 8px 16px;
      font-size: 16px;
      font-weight: 500;
      color: var(--text);
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 999px;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.08s ease;
    }
    .chip:hover { border-color: var(--primary); }
    .chip:active, .chip[aria-pressed="true"] {
      background: var(--primary);
      border-color: var(--primary);
      color: var(--on-primary);
      transform: scale(0.98);
    }
    .sr-file {
      position: absolute;
      width: 1px;
      height: 1px;
      opacity: 0;
      overflow: hidden;
      pointer-events: none;
    }
    .camera-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      min-height: 48px;
      padding: 12px 16px;
      font-size: 16px;
      font-weight: 600;
      color: var(--text);
      background: var(--surface-subtle);
      border: 1.5px dashed var(--border);
      border-radius: 8px;
      cursor: pointer;
      transition: border-color 0.15s ease, transform 0.08s ease;
    }
    .camera-btn:hover { border-color: var(--primary); }
    .camera-btn:active { transform: scale(0.99); }
    .thumb-wrap {
      margin-top: 16px;
      display: none;
      align-items: center;
      gap: 16px;
      padding: 8px;
      border-radius: 8px;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
    }
    .thumb-wrap.visible { display: flex; }
    .thumb-img {
      width: 64px;
      height: 64px;
      object-fit: cover;
      border-radius: 8px;
      flex-shrink: 0;
    }
    .thumb-meta { font-size: 16px; color: var(--text-muted); flex: 1; }
    .clear-photo {
      min-height: 48px;
      padding: 8px 16px;
      font-size: 16px;
      font-weight: 600;
      color: var(--danger);
      background: transparent;
      border: 1px solid var(--danger);
      border-radius: 8px;
      cursor: pointer;
    }
    .btn-primary, .btn-secondary {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      min-height: 48px;
      padding: 12px 16px;
      font-size: 16px;
      font-weight: 600;
      border-radius: 8px;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 0.15s ease, transform 0.08s ease;
    }
    .btn-primary {
      background: var(--primary);
      color: var(--on-primary);
      border: none;
    }
    .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
    .btn-primary:active:not(:disabled) { background: var(--primary-pressed); transform: scale(0.99); }
    .btn-primary:disabled { opacity: 0.65; cursor: not-allowed; }
    .btn-secondary {
      margin-top: 16px;
      background: var(--surface-subtle);
      color: var(--text);
      border: 1px solid var(--border);
    }
    .err-msg {
      margin-top: 8px;
      padding: 12px 16px;
      border-radius: 8px;
      background: var(--danger-bg);
      color: var(--danger);
      font-size: 16px;
      font-weight: 500;
    }
    .banner-warn {
      padding: 16px;
      border-radius: 8px;
      background: var(--warning-bg);
      color: var(--warning);
      border: 1px solid var(--warning);
      margin-bottom: 24px;
    }
    .banner-warn strong { display: block; font-size: 16px; margin-bottom: 4px; }
    .badge-delayed {
      display: inline-block;
      margin-top: 8px;
      padding: 4px 16px;
      border-radius: 999px;
      background: var(--warning-bg);
      color: var(--warning);
      border: 1px solid var(--warning);
      font-size: 16px;
      font-weight: 700;
    }
    .status-chip {
      display: inline-block;
      padding: 4px 16px;
      border-radius: 999px;
      font-size: 16px;
      font-weight: 600;
      background: var(--success-bg);
      color: var(--success);
    }
    .check-circle {
      width: 56px;
      height: 56px;
      border-radius: 999px;
      background: var(--success-bg);
      color: var(--success);
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 16px;
    }
    .key-box {
      padding: 16px;
      border-radius: 8px;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      margin: 16px 0;
    }
    .key-val { font-size: 24px; font-weight: 700; line-height: 1.25; }
    .stepper {
      list-style: none;
      margin: 16px 0 24px;
      padding: 0;
      display: grid;
      gap: 8px;
    }
    .step-item {
      display: flex;
      align-items: center;
      gap: 16px;
      min-height: 48px;
      padding: 8px 16px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-subtle);
      font-size: 16px;
      font-weight: 500;
    }
    .step-item.done {
      border-color: var(--success);
      background: var(--success-bg);
      color: var(--success);
      font-weight: 600;
    }
    .step-item.active {
      border-color: var(--primary);
      font-weight: 700;
    }
    .spinner {
      width: 18px;
      height: 18px;
      border: 2.5px solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      animation: spin 0.75s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
      }
    }
  `;
}

function renderErrorPage({ statusCode, title, message, nextStep }) {
  return {
    statusCode,
    headers: { 'Content-Type': ['text/html; charset=utf-8'] },
    body: `<!doctype html><html lang="en"><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>${esc(title)} — Fix It</title>
      <style>${baseStyles()}</style>
    </head><body>
      <main class="shell">
        <section class="card" role="alert" aria-live="assertive">
          <div class="eyebrow">Fix It</div>
          <h1>${esc(title)}</h1>
          <p class="meta">${esc(message)}</p>
          <div class="key-box">
            <strong>Next step</strong>
            <div>${esc(nextStep)}</div>
          </div>
        </section>
      </main>
    </body></html>`
  };
}

async function renderStatusPage(assetId, sig, asset, openRec) {
  const baseUrl = (await webTrigger.getUrl('fixit-web')).toString();
  const sep = baseUrl.includes('?') ? '&' : '?';
  const reportUrl = `${baseUrl}${sep}asset=${encodeURIComponent(assetId)}&sig=${encodeURIComponent(sig)}`;

  let issueKey = openRec?.issueKey || 'Pending';
  let rawStatus = 'Reported';
  let jiraUpdated = openRec?.updatedAt || openRec?.createdAt || null;
  let reporterCount = openRec?.count || 1;

  if (openRec?.issueKey) {
    const chk = await api.asApp().requestJira(route`/rest/api/3/issue/${openRec.issueKey}?fields=status,updated`);
    if (chk.ok) {
      const chkData = await chk.json();
      rawStatus = chkData.fields?.status?.name || rawStatus;
      jiraUpdated = chkData.fields?.updated || jiraUpdated;
    }
  }

  const st = friendlyStatus(rawStatus, jiraUpdated);
  const steps = ['Reported', 'Assigned', 'In progress', 'Fixed'];
  const stepHtml = steps.map((label, idx) => {
    const cls = idx < st.stepIndex ? 'step-item done' : idx === st.stepIndex ? 'step-item active' : 'step-item';
    const prefix = idx < st.stepIndex ? '✓ ' : idx === st.stepIndex ? '● ' : '○ ';
    return `<li class="${cls}">${prefix}${esc(label)}</li>`;
  }).join('');

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['text/html; charset=utf-8'] },
    body: `<!doctype html><html lang="en"><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Status — ${esc(asset.name)}</title>
      <style>${baseStyles()}</style>
    </head><body>
      <main class="shell">
        <section class="card" aria-live="polite">
          <div class="eyebrow">Fix It • ${esc(asset.category)}</div>
          <h1>${esc(asset.name)}</h1>
          <p class="meta">${esc(asset.location)}</p>
          <span class="status-chip">${esc(st.label)}</span>
          ${st.delayed ? '<div><span class="badge-delayed">Delayed</span></div>' : ''}
          <div class="key-box">
            <div>Ticket: <strong>${esc(issueKey)}</strong></div>
            <div>Reporters: <strong>${reporterCount}</strong></div>
            <div>Last updated: <strong id="updated-time">${esc(jiraUpdated || 'Just now')}</strong></div>
          </div>
          <ol class="stepper" aria-label="Repair progress">
            ${stepHtml}
          </ol>
          <a class="btn-secondary" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`Fix It status for ${asset.name} (${issueKey}): ${st.label} — ${reportUrl}`)}">Share status on WhatsApp</a>
          <a class="btn-primary" href="${esc(reportUrl)}">Back to Report Form</a>
        </section>
      </main>
      <script>
        (function () {
          const el = document.getElementById('updated-time');
          if (!el) return;
          const raw = el.textContent.trim();
          const d = new Date(raw);
          if (!Number.isNaN(d.getTime())) {
            el.textContent = d.toLocaleString();
          }
        })();
      </script>
    </body></html>`
  };
}

async function renderStickerPage(assetId, sig, asset) {
  const baseUrl = (await webTrigger.getUrl('fixit-web')).toString();
  const sep = baseUrl.includes('?') ? '&' : '?';
  const reportUrl = `${baseUrl}${sep}asset=${encodeURIComponent(assetId)}&sig=${encodeURIComponent(sig)}`;

  const qrSvg = await QRCode.toString(reportUrl, {
    type: 'svg',
    width: 220,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#000000', light: '#FFFFFF' }
  });

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['text/html; charset=utf-8'] },
    body: `<!doctype html><html lang="en"><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Fix It QR Sticker — ${esc(asset.name)}</title>
      <style>
        * { box-sizing: border-box; }
        body {
          margin: 0;
          padding: 16px;
          background: #FFFFFF;
          color: #000000;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          display: flex;
          flex-direction: column;
          align-items: center;
        }
        .sticker {
          width: 100%;
          max-width: 480px;
          background: #FFFFFF;
          color: #000000;
          border: 2px solid #000000;
          border-radius: 12px;
          padding: 24px;
          text-align: center;
        }
        .asset-name {
          font-size: 26px;
          line-height: 1.2;
          font-weight: 800;
          color: #000000;
          margin: 0 0 8px;
        }
        .cta {
          font-size: 18px;
          font-weight: 700;
          color: #000000;
          margin: 8px 0 16px;
        }
        .qr-quiet {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          padding: 12px;
          background: #FFFFFF;
        }
        .qr-quiet svg {
          width: 5cm;
          height: 5cm;
          min-width: 170px;
          min-height: 170px;
          display: block;
        }
        .powered {
          margin-top: 16px;
          font-size: 14px;
          font-weight: 600;
          color: #000000;
        }
        .actions {
          margin-top: 16px;
          width: 100%;
          max-width: 480px;
        }
        .print-btn {
          width: 100%;
          min-height: 48px;
          padding: 12px 16px;
          font-size: 16px;
          font-weight: 700;
          background: #000000;
          color: #FFFFFF;
          border: 2px solid #000000;
          border-radius: 8px;
          cursor: pointer;
        }
        @page {
          size: A6 portrait;
          margin: 4mm;
        }
        @media print {
          body {
            padding: 0;
            background: #FFFFFF;
          }
          .actions {
            display: none;
          }
          .sticker {
            width: 100%;
            max-width: none;
            border: 1.5pt solid #000000;
            border-radius: 6pt;
            padding: 6mm;
          }
          .qr-quiet svg {
            width: 4.8cm;
            height: 4.8cm;
          }
        }
      </style>
    </head><body>
      <main class="sticker">
        <h1 class="asset-name">${esc(asset.name)}</h1>
        <div class="cta">Scan to report a problem</div>
        <div class="cta-hi">समस्या की शिकायत करने के लिए स्कैन करें</div>
        <div class="qr-quiet" aria-label="QR code to report a problem">${qrSvg}</div>
        <div class="powered">Powered by Fix It</div>
      </main>
      <div class="actions">
        <button type="button" class="print-btn" onclick="window.print()">Print Sticker</button>
      </div>
    </body></html>`
  };
}

export const webHandler = async (req) => {
  const q = req.queryParameters || {};
  const printAssetId = Array.isArray(q.print) ? q.print[0] : q.print;
  const viewMode = Array.isArray(q.view) ? q.view[0] : q.view;
  const assetId = printAssetId || (Array.isArray(q.asset) ? q.asset[0] : q.asset);
  const sig = Array.isArray(q.sig) ? q.sig[0] : q.sig;

  if (!verifySig(assetId, sig)) {
    return renderErrorPage({
      statusCode: 403,
      title: 'Invalid QR code',
      message: 'This QR code link is missing or does not match a valid Fix It asset signature.',
      nextStep: 'Scan the official Fix It sticker placed directly on the equipment or ask facilities for a fresh sticker.'
    });
  }

  const asset = (await kvs.get(`asset:${assetId}`)) || { id: assetId, name: assetId, location: 'Facility', category: 'general' };

  if (printAssetId) {
    return await renderStickerPage(assetId, sig, asset);
  }

  const openKey = `open:${assetId}`;
  const claimKey = `claim:${assetId}`;

  if (viewMode === 'status') {
    const activeOpen = await getActiveOpenRecord(openKey);
    return await renderStatusPage(assetId, sig, asset, activeOpen);
  }

  if (req.method === 'POST') {
    try {
      if (!(await checkRateLimit(assetId))) {
        return {
          statusCode: 429,
          headers: { 'Content-Type': ['application/json; charset=utf-8'] },
          body: JSON.stringify({
            error: 'Too many reports submitted for this item. Please wait 1 minute and try again.',
            nextStep: 'Wait 60 seconds, then tap Submit report once more.'
          })
        };
      }

      const payload = JSON.parse(req.body || '{}');
      const note = String(payload.note || '').trim().slice(0, 300);
      const reporterId = String(payload.reporterId || 'anon').slice(0, 64);
      if (!note) {
        return {
          statusCode: 400,
          headers: { 'Content-Type': ['application/json; charset=utf-8'] },
          body: JSON.stringify({ error: 'Please enter or select what is wrong before submitting.' })
        };
      }

      const existing = await getActiveOpenRecord(openKey);
      if (existing) {
        const resBody = await collapseIntoOpenTicket(openKey, existing, assetId, asset, note, reporterId, payload.photoBase64);
        return { statusCode: 200, headers: { 'Content-Type': ['application/json; charset=utf-8'] }, body: JSON.stringify(resBody) };
      }

      const existingClaim = await kvs.get(claimKey);
      if (existingClaim && existingClaim.at && (Date.now() - existingClaim.at > 60000)) {
        await kvs.delete(claimKey);
      }

      let wonLock = false;
      try {
        await kvs.set(claimKey, { at: Date.now() }, { keyPolicy: 'FAIL_IF_EXISTS' });
        wonLock = true;
      } catch (_lockErr) {
        wonLock = false;
      }

      if (wonLock) {
        try {
          const insideOpen = await getActiveOpenRecord(openKey);
          const resBody = insideOpen
            ? await collapseIntoOpenTicket(openKey, insideOpen, assetId, asset, note, reporterId, payload.photoBase64)
            : await createNewTicket(openKey, assetId, asset, note, reporterId, payload.photoBase64);
          return { statusCode: 200, headers: { 'Content-Type': ['application/json; charset=utf-8'] }, body: JSON.stringify(resBody) };
        } finally {
          await kvs.delete(claimKey);
        }
      } else {
        for (let attempt = 0; attempt < 3; attempt++) {
          await sleep(1000);
          const winnerOpen = await getActiveOpenRecord(openKey);
          if (winnerOpen) {
            const resBody = await collapseIntoOpenTicket(openKey, winnerOpen, assetId, asset, note, reporterId, payload.photoBase64);
            return { statusCode: 200, headers: { 'Content-Type': ['application/json; charset=utf-8'] }, body: JSON.stringify(resBody) };
          }
        }
        return { statusCode: 503, headers: { 'Content-Type': ['application/json; charset=utf-8'] }, body: JSON.stringify({ error: 'Report in progress by another user—please tap Submit again.' }) };
      }
    } catch (err) {
      return { statusCode: 500, headers: { 'Content-Type': ['application/json; charset=utf-8'] }, body: JSON.stringify({ error: err.message }) };
    }
  }

  let existingStatus = null;
  const openRec = await getActiveOpenRecord(openKey);
  if (openRec) {
    const chk = await api.asApp().requestJira(route`/rest/api/3/issue/${openRec.issueKey}?fields=status,priority`);
    if (chk.ok) {
      const chkData = await chk.json();
      const st = friendlyStatus(chkData.fields?.status?.name);
      existingStatus = {
        issueKey: openRec.issueKey,
        status: st.label,
        count: openRec.count || 1,
        priority: chkData.fields?.priority?.name || openRec.priority || 'Medium'
      };
    }
  }

  const baseUrl = (await webTrigger.getUrl('fixit-web')).toString();
  const sep = baseUrl.includes('?') ? '&' : '?';
  const statusUrl = `${baseUrl}${sep}asset=${encodeURIComponent(assetId)}&sig=${encodeURIComponent(sig)}&view=status`;

  const statusBanner = existingStatus ? `
    <div class="banner-warn" role="status" aria-live="polite">
      <strong>Already reported — ${esc(existingStatus.status)}</strong>
      <div>Ticket <strong>${esc(existingStatus.issueKey)}</strong> • <strong>${existingStatus.count}</strong> ${existingStatus.count === 1 ? 'person' : 'people'} reported this • Priority: ${esc(existingStatus.priority)}</div>
      <div style="margin-top:8px">Add a note or photo below to boost priority without creating a duplicate ticket.</div>
    </div>` : '';

  const quickPicks = ['Not working', 'Broken', 'Leaking', 'Noisy', 'Other'];
  const chipsHtml = quickPicks.map(label =>
    `<button type="button" class="chip" data-chip="${esc(label)}" aria-pressed="false">${esc(label)}</button>`
  ).join('');

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['text/html; charset=utf-8'] },
    body: `<!doctype html><html lang="en"><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Report Issue — ${esc(asset.name)}</title>
      <style>${baseStyles()}</style>
    </head><body>
      <main class="shell">
        <section id="offline-banner" class="banner-warn" role="alert" aria-live="assertive" style="display:none">
          <strong>You are offline</strong>
          <div>Check your Wi-Fi or mobile data connection, then tap Submit report again.</div>
        </section>

        <section id="form-card" class="card">
          <div class="eyebrow">Fix It • ${esc(asset.category)}</div>
          <h1>${esc(asset.name)}</h1>
          <p class="meta">${esc(asset.location)} • ${esc(asset.category)}</p>

          ${statusBanner}

          <form id="f" novalidate>
            <div class="field">
              <label for="note">Issue summary</label>
              <input id="note" name="note" type="text" required maxlength="300" autocomplete="off" placeholder="e.g., Flickering display or paper jam" aria-describedby="note-err" />
              <div class="chips" role="group" aria-label="Quick issue picks">
                ${chipsHtml}
              </div>
              <div id="note-err" class="err-msg" role="alert" aria-live="polite" style="display:none"></div>
            </div>

            <div class="field">
              <label for="photo">Photo (optional)</label>
              <input id="photo" class="sr-file" type="file" accept="image/*" capture="environment" />
              <label for="photo" class="camera-btn">Take photo</label>
              <div id="thumb-wrap" class="thumb-wrap">
                <img id="thumb-img" class="thumb-img" alt="Selected photo preview" />
                <div class="thumb-meta" id="thumb-name">Photo attached</div>
                <button type="button" id="clear-photo" class="clear-photo">Remove</button>
              </div>
            </div>

            <button id="btn" type="submit" class="btn-primary">
              ${existingStatus ? 'Add My Report (+1)' : 'Submit Report'}
            </button>
          </form>

          <div id="result" aria-live="polite" style="margin-top:16px"></div>
        </section>

        <section id="success-card" class="card" aria-live="polite" style="display:none"></section>
      </main>

      <script>
        const STATUS_URL = ${JSON.stringify(statusUrl)};
        let submitting = false;

        function getReporterId() {
          let id = localStorage.getItem('fixit_rid');
          if (!id) {
            id = 'r_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
            localStorage.setItem('fixit_rid', id);
          }
          return id;
        }

        function setButtonLoading(isLoading, text) {
          const btn = document.getElementById('btn');
          btn.disabled = isLoading;
          btn.setAttribute('aria-busy', isLoading ? 'true' : 'false');
          if (isLoading) {
            btn.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>' + text + '</span>';
          } else {
            btn.textContent = text;
          }
        }

        function showFieldError(msg) {
          const errEl = document.getElementById('note-err');
          errEl.textContent = msg;
          errEl.style.display = 'block';
        }

        function clearFieldError() {
          const errEl = document.getElementById('note-err');
          errEl.textContent = '';
          errEl.style.display = 'none';
        }

        document.querySelectorAll('.chip').forEach((chip) => {
          chip.addEventListener('click', () => {
            const val = chip.getAttribute('data-chip') || '';
            const input = document.getElementById('note');
            input.value = val;
            clearFieldError();
            document.querySelectorAll('.chip').forEach(c => c.setAttribute('aria-pressed', 'false'));
            chip.setAttribute('aria-pressed', 'true');
            input.focus();
          });
        });

        const photoInput = document.getElementById('photo');
        const thumbWrap = document.getElementById('thumb-wrap');
        const thumbImg = document.getElementById('thumb-img');
        const thumbName = document.getElementById('thumb-name');
        const clearPhotoBtn = document.getElementById('clear-photo');

        photoInput.addEventListener('change', () => {
          const file = photoInput.files && photoInput.files[0];
          if (!file) {
            thumbWrap.classList.remove('visible');
            return;
          }
          const url = URL.createObjectURL(file);
          thumbImg.src = url;
          thumbName.textContent = file.name || 'Captured photo';
          thumbWrap.classList.add('visible');
        });

        clearPhotoBtn.addEventListener('click', () => {
          photoInput.value = '';
          thumbImg.removeAttribute('src');
          thumbWrap.classList.remove('visible');
        });

        function updateOfflineBanner() {
          const banner = document.getElementById('offline-banner');
          banner.style.display = navigator.onLine ? 'none' : 'block';
        }
        window.addEventListener('online', updateOfflineBanner);
        window.addEventListener('offline', updateOfflineBanner);
        updateOfflineBanner();

        async function compressImage(file) {
          return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
              const canvas = document.createElement('canvas');
              const max = 1024;
              const scale = Math.min(1, max / Math.max(img.width, img.height));
              canvas.width = img.width * scale;
              canvas.height = img.height * scale;
              canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
              resolve(canvas.toDataURL('image/jpeg', 0.75));
            };
            img.src = URL.createObjectURL(file);
          });
        }

        function escClient(v) {
          return String(v || '').replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
          }[c]));
        }

        function renderSuccessScreen(data) {
          const formCard = document.getElementById('form-card');
          const successCard = document.getElementById('success-card');
          const reporterLine = data.collapsed
            ? 'Already reported by ' + escClient(data.otherReportersCount) + ' others. We added your report.'
            : 'You are reporter #' + escClient(data.count);

          successCard.innerHTML =
            '<div class="check-circle" aria-hidden="true">✓</div>' +
            '<h1>' + (data.collapsed ? 'Report added' : 'Report received') + '</h1>' +
            '<p class="meta">' + reporterLine + '</p>' +
            '<span class="status-chip">' + escClient(data.status || 'Reported') + '</span>' +
            '<div class="key-box">' +
              '<div class="eyebrow" style="margin-bottom:4px">Ticket Key</div>' +
              '<div class="key-val">' + escClient(data.issueKey) + '</div>' +
            '</div>' +
            '<a class="btn-primary" href="' + escClient(STATUS_URL) + '">View Status Tracker</a>';

          formCard.style.display = 'none';
          successCard.style.display = 'block';
        }

        document.getElementById('f').addEventListener('submit', async (e) => {
          e.preventDefault();
          if (submitting) return;

          if (!navigator.onLine) {
            updateOfflineBanner();
            showFieldError('No internet connection. Reconnect and try again.');
            return;
          }

          const noteVal = document.getElementById('note').value.trim();
          if (!noteVal) {
            showFieldError('Please describe the issue or pick an option above.');
            document.getElementById('note').focus();
            return;
          }
          clearFieldError();

          submitting = true;
          const resBox = document.getElementById('result');
          resBox.innerHTML = '';
          setButtonLoading(true, 'Submitting...');

          try {
            const file = photoInput.files && photoInput.files[0];
            const photoBase64 = file ? await compressImage(file) : null;
            const r = await fetch(window.location.href, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ note: noteVal, photoBase64, reporterId: getReporterId() })
            });
            const data = await r.json();
            if (!r.ok) {
              const errText = data.nextStep ? (data.error + ' ' + data.nextStep) : (data.error || 'Could not submit report.');
              throw new Error(errText);
            }
            renderSuccessScreen(data);
          } catch (err) {
            const offlineHint = !navigator.onLine ? ' Check your connection and retry.' : '';
            resBox.innerHTML = '<div class="err-msg" role="alert">' + escClient(err.message) + escClient(offlineHint) + '</div>';
            submitting = false;
            setButtonLoading(false, 'Try Again');
          }
        });
      </script>
    </body></html>`
  };
};

export const getTicketAction = async ({ issueKey }) => {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,status,priority,description`);
  if (!res.ok) return { error: `Failed to fetch ${issueKey}: ${res.status}` };
  const data = await res.json();
  return {
    key: data.key,
    summary: data.fields.summary,
    status: data.fields.status?.name,
    priority: data.fields.priority?.name
  };
};