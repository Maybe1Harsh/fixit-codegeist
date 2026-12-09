import api, { route } from '@forge/api';
export { handler } from './resolvers';

export const webHandler = async (req) => {
  if (req.method === 'POST') {
    try {
      const payload = JSON.parse(req.body);

      // 1. Find Service Desk ID for project FIX
      const sdRes = await api.asApp().requestJira(route`/rest/servicedeskapi/servicedesk`);
      const sdData = await sdRes.json();
      const desk = (sdData.values || []).find(d => d.projectKey === 'FIX');
      if (!desk) return { statusCode: 400, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: 'FIX service desk not found', sdData }) };

      // 2. Find first Request Type ID
      const rtRes = await api.asApp().requestJira(route`/rest/servicedeskapi/servicedesk/${desk.id}/requesttype`);
      const rtData = await rtRes.json();
      const reqType = (rtData.values || [])[0];
      if (!reqType) return { statusCode: 400, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: 'No request type found', rtData }) };

      // 3. Create JSM Customer Request as the app
      const createRes = await api.asApp().requestJira(route`/rest/servicedeskapi/request`, {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceDeskId: desk.id,
          requestTypeId: reqType.id,
          requestFieldValues: { summary: payload.summary || 'QR Spike Test', description: payload.summary || 'Reported via Fix It QR' }
        })
      });
      const ticket = await createRes.json();
      if (!createRes.ok) return { statusCode: createRes.status, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify(ticket) };

      // 4. Attach photo if provided
      let attachStatus = 'No photo';
      if (payload.photoBase64) {
        const buf = Buffer.from(payload.photoBase64.split(',')[1], 'base64');
        const boundary = '----ForgeBoundary' + Date.now();
        const header = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="issue.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`;
        const footer = `\r\n--${boundary}--\r\n`;
        const multipartBody = Buffer.concat([Buffer.from(header), buf, Buffer.from(footer)]);

        const attRes = await api.asApp().requestJira(route`/rest/api/3/issue/${ticket.issueKey}/attachments`, {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'X-Atlassian-Token': 'no-check',
            'Content-Type': `multipart/form-data; boundary=${boundary}`
          },
          body: multipartBody
        });
        attachStatus = attRes.ok ? 'Attached!' : `Attach failed (${attRes.status}): ${await attRes.text()}`;
      }

      return {
        statusCode: 200,
        headers: { 'Content-Type': ['application/json'] },
        body: JSON.stringify({ ok: true, issueKey: ticket.issueKey, requestType: reqType.name, attachStatus })
      };
    } catch (err) {
      return { statusCode: 500, headers: { 'Content-Type': ['application/json'] }, body: JSON.stringify({ error: err.message }) };
    }
  }

  return {
    statusCode: 200,
    headers: { 'Content-Type': ['text/html'] },
    body: `<!doctype html><html><body style="font-family:sans-serif;padding:20px;max-width:420px">
      <h2>Fix It Spike (Q2 + Q3)</h2>
      <input id="note" placeholder="What is broken?" style="width:100%;padding:10px;margin-bottom:10px" /><br/>
      <input id="photo" type="file" accept="image/*" style="margin-bottom:10px" /><br/>
      <button onclick="send()" style="padding:10px 20px">Submit Test</button>
      <pre id="out" style="background:#f4f4f4;padding:10px;margin-top:15px;white-space:pre-wrap"></pre>
      <script>
        async function send() {
          const out = document.getElementById('out');
          out.textContent = 'Sending...';
          const file = document.getElementById('photo').files[0];
          let photoBase64 = null;
          if (file) {
            photoBase64 = await new Promise(r => {
              const reader = new FileReader();
              reader.onload = () => r(reader.result);
              reader.readAsDataURL(file);
            });
          }
          const res = await fetch(window.location.href, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ summary: document.getElementById('note').value, photoBase64 })
          });
          out.textContent = await res.text();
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
