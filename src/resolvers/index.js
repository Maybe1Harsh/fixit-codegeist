import Resolver from '@forge/resolver';
import api, { route, webTrigger } from '@forge/api';
import { kvs } from '@forge/kvs';
import { signAsset } from '../index';

const resolver = new Resolver();

const ASSET_INDEX_KEY = 'asset:ids';

const DEMO_ASSETS = [
  { id: 'projector-204', name: 'Projector Room 204', location: 'Block A, 2nd Floor', category: 'av_equipment' },
  { id: 'printer-lobby-1', name: 'Lobby Multifunction Printer', location: 'Main Lobby, Ground Floor', category: 'printer' },
  { id: 'hvac-301', name: 'Conference Room 301 AC', location: 'Block B, 3rd Floor', category: 'hvac' },
  { id: 'panel-b1-main', name: 'Basement Distribution Panel', location: 'Basement B1, Utility Alcove', category: 'electrical' },
  { id: 'sink-pantry-2', name: '2nd Floor Pantry Sink Line', location: 'Block A, 2nd Floor Pantry', category: 'water_leak' }
];

function slugifyId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

async function listDeskRequestTypes(projectKey) {
  if (!projectKey) return [];
  const sdRes = await api.asUser().requestJira(route`/rest/servicedeskapi/servicedesk`);
  if (!sdRes.ok) return [];
  const sdData = await sdRes.json();
  const desk = (sdData.values || []).find(d => d.projectKey === projectKey);
  if (!desk) return [];

  const rtRes = await api.asUser().requestJira(route`/rest/servicedeskapi/servicedesk/${desk.id}/requesttype`);
  if (!rtRes.ok) return [];
  const rtData = await rtRes.json();
  return (rtData.values || []).map(rt => ({
    id: String(rt.id),
    name: rt.name,
    description: rt.description || ''
  }));
}

async function getStoredAssetsWithUrls() {
  const ids = (await kvs.get(ASSET_INDEX_KEY)) || [];
  const webUrl = (await webTrigger.getUrl('fixit-web')).toString();
  const sep = webUrl.includes('?') ? '&' : '?';

  const items = [];
  for (const id of ids) {
    const rec = await kvs.get(`asset:${id}`);
    if (!rec) continue;
    const sig = signAsset(id);
    const openRec = await kvs.get(`open:${id}`);
    items.push({
      ...rec,
      sig,
      reportUrl: `${webUrl}${sep}asset=${encodeURIComponent(id)}&sig=${encodeURIComponent(sig)}`,
      printUrl: `${webUrl}${sep}print=${encodeURIComponent(id)}&sig=${encodeURIComponent(sig)}`,
      openTicket: openRec?.issueKey || null,
      openCount: openRec?.count || 0
    });
  }
  return { items, webUrl };
}

resolver.define('getAdminState', async () => {
  const cfg = (await kvs.get('cfg')) || { projectKey: '', requestTypeId: '' };

  const sdRes = await api.asUser().requestJira(route`/rest/servicedeskapi/servicedesk`);
  const sdData = sdRes.ok ? await sdRes.json() : { values: [] };
  const projects = (sdData.values || []).map(d => ({
    key: d.projectKey,
    name: d.projectName || d.projectKey,
    serviceDeskId: String(d.id)
  }));

  const activeProjectKey = cfg.projectKey || projects[0]?.key || '';
  const requestTypes = await listDeskRequestTypes(activeProjectKey);
  const { items: assets, webUrl } = await getStoredAssetsWithUrls();

  return {
    cfg: {
      projectKey: activeProjectKey,
      requestTypeId: cfg.requestTypeId || requestTypes[0]?.id || '',
      saved: Boolean(cfg.projectKey && cfg.requestTypeId)
    },
    projects,
    requestTypes,
    assets,
    webUrl
  };
});

resolver.define('getRequestTypes', async ({ payload }) => {
  const projectKey = payload?.projectKey || '';
  const requestTypes = await listDeskRequestTypes(projectKey);
  return { requestTypes, defaultRequestTypeId: requestTypes[0]?.id || '' };
});

resolver.define('saveConfig', async ({ payload }) => {
  const projectKey = String(payload?.projectKey || '').trim();
  const requestTypeId = String(payload?.requestTypeId || '').trim();
  if (!projectKey || !requestTypeId) {
    return { ok: false, error: 'Please choose both a JSM project and a request type.' };
  }
  const nextCfg = { projectKey, requestTypeId, updatedAt: new Date().toISOString() };
  await kvs.set('cfg', nextCfg);
  return { ok: true, cfg: nextCfg };
});

resolver.define('registerAsset', async ({ payload }) => {
  const id = slugifyId(payload?.id || payload?.name);
  const name = String(payload?.name || '').trim().slice(0, 100);
  const location = String(payload?.location || '').trim().slice(0, 120);
  const category = String(payload?.category || 'general').trim() || 'general';

  if (!id || !name || !location) {
    return { ok: false, error: 'Asset ID/Name, display name, and location are required.' };
  }

  const asset = { id, name, location, category, createdAt: new Date().toISOString() };
  await kvs.set(`asset:${id}`, asset);

  const ids = (await kvs.get(ASSET_INDEX_KEY)) || [];
  if (!ids.includes(id)) {
    ids.unshift(id);
    await kvs.set(ASSET_INDEX_KEY, ids);
  }

  const { items: assets } = await getStoredAssetsWithUrls();
  return { ok: true, asset, assets };
});

resolver.define('loadDemoData', async () => {
  const ids = (await kvs.get(ASSET_INDEX_KEY)) || [];
  const nextIds = [...ids];

  for (const demo of DEMO_ASSETS) {
    const existing = await kvs.get(`asset:${demo.id}`);
    if (!existing) {
      await kvs.set(`asset:${demo.id}`, { ...demo, createdAt: new Date().toISOString() });
    }
    if (!nextIds.includes(demo.id)) {
      nextIds.push(demo.id);
    }
  }

  await kvs.set(ASSET_INDEX_KEY, nextIds);
  const { items: assets } = await getStoredAssetsWithUrls();
  return { ok: true, count: DEMO_ASSETS.length, assets };
});

export const handler = resolver.getDefinitions();
