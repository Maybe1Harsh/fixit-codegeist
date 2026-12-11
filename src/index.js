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

function friendlyStatus(jiraStatus) {
  const s = (jiraStatus || '').toLowerCase();
  if (s.includes('done') || s.includes('resolved') || s.includes('closed')) return { label: 'Fixed', closed: true };
  if (s.includes('progress')) return { label: 'In progress', closed: false };
  if (s.includes('assigned') || s.includes('pending')) return { label: 'Technician assigned', closed: false };
  return { label: 'Reported', closed: false };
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
  const chk = await api.asApp().requestJira(route`/rest/api/3/issue/${openRec.issueKey}?fields=status,priority`);
  if (!chk.ok) {
    await kvs.delete(openKey);
    return null;
  }
  const chkData = await chk.json();
  const st = friendlyStatus(chkData.fields?.status?.name);
  if (st.closed) {
    await kvs.delete(openKey);
    return null;
  }
  return openRec;
}

async function collapseIntoOpenTicket(openKey, openRec, assetId, asset, note, reporterId, photoBase64) {
  const reporters = Array.isArray(openRec.reporterIds) ? openRec.reporterIds : [];
  if (!reporters.includes(reporterId)) reporters.push(reporterId);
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

  openRec.reporterIds = reporters;
  openRec.count = count;
  openRec.priority = priority;
  await kvs.set(openKey, openRec);

  return { ok: true, collapsed: true, issueKey: openRec.issueKey, count, priority, status: 'Reported' };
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

  const createRes = await api.asApp().requestJira(route`/rest/servicedeskapi/request`, {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      serviceDeskId: desk.id,
      requestTypeId: reqType.id,
      requestFieldValues: {
        summary: `[${asset.name}] ${note}`,
        description: `Asset: ${asset.name}\nLocation: ${asset.location}\nCategory: ${asset.category}\nReported note: ${note}`
      }
    })
  });
  const ticket = await createRes.json();
  if (!createRes.ok) throw new Error(ticket.errorMessage || 'Failed to create JSM request');

  const { priority, isSafety } = computePriority(1, asset.category);
  await api.asApp().requestJira(route`/rest/api/3/issue/${ticket.issueKey}`, {
    method: 'PUT',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        priority: { name: priority },
        labels: ['fixit', `asset-${assetId}`, `cat-${asset.category}`]
      }
    })
  });

  if (isSafety) {
    await addInternalComment(ticket.issueKey, `Auto-triaged to ${priority}: safety-sensitive category (${asset.category}).`);
  }

  await attachPhoto(ticket.issueKey, photoBase64);

  const newRec = { issueKey: ticket.issueKey, reporterIds: [reporterId], count: 1, priority, createdAt: new Date().toISOString() };
  await kvs.set(openKey, newRec);

  return { ok: true, collapsed: false, issueKey: ticket.issueKey, count: 1, priority, status: 'Reported' };
}

async function renderStickerPage(assetId, sig, asset) {
  const baseUrl = (await webTrigger.getUrl('fixit-web')).toString();
  const sep = baseUrl.includes('?') ? '&' : '?';
  const reportUrl = `${baseUrl}${sep}asset=${encodeURIComponent(assetId)}&sig=${encodeURIComponent(sig)}`;

  const qrSvg = await QRCode.toString(reportUrl, {
    type: 'svg',
    width: 200,
    margin: 1,
    color: { dark: '#0f172a', light: '#ffffff' }
  });

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['text/html'] },
    body: `<!doctype html><html><head>
      <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Fix It QR Sticker — ${esc(asset.name)}</title>
      <style>
        body { font-family: system-ui, sans-serif; background: #f1f5f9; margin: 0; padding: 24px; display: flex; flex-direction: column; align-items: center; }
        .card { width: 320px; background: #fff; border: 2px solid #0f172a; border-radius: 16px; padding: 20px; text-align: center; }
        .badge { font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #475569; }
        .title { font-size: 20px; font-weight: 800; color: #0f172a; margin: 6px 0 4px; }
        .loc { font-size: 13px; color: #475569; margin-bottom: 14px; }
        .qr-wrap { display: flex; justify-content: center; margin: 8px 0 12px; }
        .cta { font-size: 13px; font-weight: 700; color: #0f172a; }
        .sub { font-size: 11px; color: #64748b; margin-top: 4px; word-break: break-all; }
        .actions { margin-top: 16px; display: flex; gap: 10px; }
        button { padding: 10px 16px; border-radius: 8px; border: none; background: #0f172a; color: #fff; font-weight: 600; cursor: pointer; }
        @media print {
          body { background: #fff; padding: 0; }
          .actions { display: none; }
          .card { border: 1.5px solid #000; }
        }
      </style>
    </head><body>
      <div class="card">
        <div class="badge">Fix It • Instant Maintenance</div>
        <div class="title">${esc(asset.name)}</div>
        <div class="loc">${esc(asset.location)} • ${esc(asset.category)}</div>
        <div class="qr-wrap">${qrSvg}</div>
        <div class="cta">Scan to Report an Issue</div>
        <div class="sub">Asset ID: ${esc(assetId)}</div>
      </div>
      <div class="actions">
        <button onclick="window.print()">Print Sticker</button>
      </div>
    </body></html>`
  };
}

export const webHandler = async (req) => {
  const q = req.queryParameters || {};
  const printAssetId = Array.isArray(q.print) ? q.print[0] : q.print;
  const assetId = printAssetId || (Array.isArray(q.asset) ? q.asset[0] : q.asset);
  const sig = Array.isArray(q.sig) ? q.sig[0] : q.sig;

  if (!verifySig(assetId, sig)) {
    return {
      statusCode: 403,
      headers: { 'Content-Type': ['text/html'] },
      body: `<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h3>Invalid or unsigned QR code</h3><p>Please scan an official Fix It sticker.</p></body></html>`
    };
  }

  const asset = (await kvs.get(`asset:${assetId}`)) || { id: assetId, name: assetId, location: 'Facility', category: 'general' };

  if (printAssetId) {
    return await renderStickerPage(assetId, sig, asset);
  }

  const openKey = `open:${assetId}`;
  const claimKey = `claim:${assetId}`;

  if (req.method === 'POST') {
    try {
      if (!(await checkRateLimit(assetId))) {
        return { statusCode: 429, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: 'Too many reports. Please wait a minute.' }) };
      }

      const payload = JSON.parse(req.body || '{}');
      const note = String(payload.note || '').trim().slice(0, 300);
      const reporterId = String(payload.reporterId || 'anon').slice(0, 64);
      if (!note) {
        return { statusCode: 400, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: 'Please enter a short note.' }) };
      }

      const existing = await getActiveOpenRecord(openKey);
      if (existing) {
        const resBody = await collapseIntoOpenTicket(openKey, existing, assetId, asset, note, reporterId, payload.photoBase64);
        return { statusCode: 200, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify(resBody) };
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
          return { statusCode: 200, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify(resBody) };
        } finally {
          await kvs.delete(claimKey);
        }
      } else {
        for (let attempt = 0; attempt < 3; attempt++) {
          await sleep(1000);
          const winnerOpen = await getActiveOpenRecord(openKey);
          if (winnerOpen) {
            const resBody = await collapseIntoOpenTicket(openKey, winnerOpen, assetId, asset, note, reporterId, payload.photoBase64);
            return { statusCode: 200, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify(resBody) };
          }
        }
        return { statusCode: 503, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: 'Report in progress by another user—please tap Submit again.' }) };
      }
    } catch (err) {
      return { statusCode: 500, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: err.message }) };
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

  const statusBanner = existingStatus ? `
    <div style="background:#fff8e6;border:1px solid #f59e0b;border-radius:10px;padding:14px;margin-bottom:16px">
      <div style="font-weight:700;color:#92400e">Already reported — ${esc(existingStatus.status)}</div>
      <div style="font-size:14px;color:#78350f;margin-top:4px">
        Ticket <strong>${esc(existingStatus.issueKey)}</strong> • <strong>${existingStatus.count}</strong> ${existingStatus.count === 1 ? 'person' : 'people'} reported this • Priority: ${esc(existingStatus.priority)}
      </div>
      <div style="font-size:13px;color:#92400e;margin-top:6px">Add a note or photo below to boost priority without creating a duplicate ticket.</div>
    </div>` : '';

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['text/html'] },
    body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
    <body style="font-family:system-ui,sans-serif;background:#f8fafc;margin:0;padding:16px">
      <div style="max-width:440px;margin:0 auto;background:#fff;border-radius:14px;padding:20px;box-shadow:0 2px 10px rgba(0,0,0,0.06)">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#64748b">Fix It • ${esc(asset.category)}</div>
        <h2 style="margin:4px 0 2px">${esc(asset.name)}</h2>
        <div style="color:#475569;font-size:14px;margin-bottom:16px">${esc(asset.location)}</div>
        ${statusBanner}
        <form id="f" onsubmit="submitReport(event)">
          <label style="display:block;font-weight:600;margin-bottom:6px">What is wrong?</label>
          <input id="note" required maxlength="300" placeholder="e.g., No HDMI signal or flickering" style="width:100%;box-sizing:border-box;padding:12px;border:1px solid #cbd5e1;border-radius:8px;font-size:16px;margin-bottom:12px" />
          <label style="display:block;font-weight:600;margin-bottom:6px">Photo (optional)</label>
          <input id="photo" type="file" accept="image/*" style="margin-bottom:16px" />
          <button id="btn" type="submit" style="width:100%;padding:14px;background:#0f172a;color:#fff;border:none;border-radius:8px;font-size:16px;font-weight:600;cursor:pointer">
            ${existingStatus ? 'Add My Report (+1)' : 'Report Broken Item'}
          </button>
        </form>
        <div id="result" style="margin-top:16px"></div>
      </div>
      <script>
        function getReporterId() {
          let id = localStorage.getItem('fixit_rid');
          if (!id) { id = 'r_' + Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('fixit_rid', id); }
          return id;
        }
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
        async function submitReport(e) {
          e.preventDefault();
          const btn = document.getElementById('btn');
          const resBox = document.getElementById('result');
          btn.disabled = true; btn.textContent = 'Submitting...';
          try {
            const file = document.getElementById('photo').files[0];
            const photoBase64 = file ? await compressImage(file) : null;
            const r = await fetch(window.location.href, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ note: document.getElementById('note').value, photoBase64, reporterId: getReporterId() })
            });
            const data = await r.json();
            if (!r.ok) throw new Error(data.error || 'Failed');
            resBox.innerHTML = '<div style="background:#ecfdf5;border:1px solid #10b981;border-radius:10px;padding:14px;color:#065f46">' +
              '<strong>' + (data.collapsed ? 'Added to existing ticket!' : 'Report submitted!') + '</strong><br/>' +
              'Ticket: <strong>' + data.issueKey + '</strong> • Reporters: <strong>' + data.count + '</strong> • Priority: <strong>' + data.priority + '</strong>' +
              '</div>';
            btn.textContent = 'Submitted';
          } catch (err) {
            resBox.innerHTML = '<div style="color:#b91c1c">' + err.message + '</div>';
            btn.disabled = false; btn.textContent = 'Try Again';
          }
        }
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

