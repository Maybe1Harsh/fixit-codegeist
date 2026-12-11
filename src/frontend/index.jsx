import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  Select,
  Stack,
  Text,
  Textfield
} from '@forge/react';
import { invoke } from '@forge/bridge';

const CATEGORIES = [
  { label: 'AV Equipment', value: 'av_equipment' },
  { label: 'Printer', value: 'printer' },
  { label: 'HVAC', value: 'hvac' },
  { label: 'Electrical (Safety)', value: 'electrical' },
  { label: 'Water Leak (Safety)', value: 'water_leak' },
  { label: 'General', value: 'general' }
];

const App = () => {
  const [loading, setLoading] = useState(true);
  const [savingCfg, setSavingCfg] = useState(false);
  const [savingAsset, setSavingAsset] = useState(false);
  const [loadingDemo, setLoadingDemo] = useState(false);
  const [banner, setBanner] = useState(null);

  const [projects, setProjects] = useState([]);
  const [requestTypes, setRequestTypes] = useState([]);
  const [projectKey, setProjectKey] = useState('');
  const [requestTypeId, setRequestTypeId] = useState('');

  const [assetIdInput, setAssetIdInput] = useState('');
  const [assetName, setAssetName] = useState('');
  const [assetLocation, setAssetLocation] = useState('');
  const [assetCategory, setAssetCategory] = useState('av_equipment');
  const [assets, setAssets] = useState([]);

  async function loadInitial() {
    setLoading(true);
    try {
      const state = await invoke('getAdminState');
      setProjects(state.projects || []);
      setRequestTypes(state.requestTypes || []);
      setProjectKey(state.cfg?.projectKey || '');
      setRequestTypeId(state.cfg?.requestTypeId || '');
      setAssets(state.assets || []);
    } catch (err) {
      setBanner({ appearance: 'removed', text: err.message || 'Failed to load Fix It admin state.' });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadInitial();
  }, []);

  async function handleProjectChange(opt) {
    const nextKey = opt?.value || '';
    setProjectKey(nextKey);
    const res = await invoke('getRequestTypes', { projectKey: nextKey });
    setRequestTypes(res.requestTypes || []);
    setRequestTypeId(res.defaultRequestTypeId || '');
  }

  async function handleSaveConfig() {
    setSavingCfg(true);
    setBanner(null);
    try {
      const res = await invoke('saveConfig', { projectKey, requestTypeId });
      if (!res.ok) {
        setBanner({ appearance: 'removed', text: res.error });
      } else {
        setBanner({
          appearance: 'success',
          text: `Saved setup: tickets will open in ${projectKey} (Request Type ${requestTypeId}).`
        });
      }
    } catch (err) {
      setBanner({ appearance: 'removed', text: err.message || 'Could not save setup.' });
    } finally {
      setSavingCfg(false);
    }
  }

  async function handleRegisterAsset() {
    setSavingAsset(true);
    setBanner(null);
    try {
      const res = await invoke('registerAsset', {
        id: assetIdInput || assetName,
        name: assetName,
        location: assetLocation,
        category: assetCategory
      });
      if (!res.ok) {
        setBanner({ appearance: 'removed', text: res.error });
      } else {
        setAssets(res.assets || []);
        setAssetIdInput('');
        setAssetName('');
        setAssetLocation('');
        setBanner({ appearance: 'success', text: `Registered asset "${res.asset.name}" (${res.asset.id}).` });
      }
    } catch (err) {
      setBanner({ appearance: 'removed', text: err.message || 'Could not register asset.' });
    } finally {
      setSavingAsset(false);
    }
  }

  async function handleLoadDemo() {
    setLoadingDemo(true);
    setBanner(null);
    try {
      const res = await invoke('loadDemoData');
      setAssets(res.assets || []);
      setBanner({ appearance: 'success', text: `Loaded ${res.count} demo assets with signed QR & sticker links.` });
    } catch (err) {
      setBanner({ appearance: 'removed', text: err.message || 'Failed to load demo data.' });
    } finally {
      setLoadingDemo(false);
    }
  }

  if (loading) {
    return (
      <Box padding="space.300">
        <Text>Loading Fix It Admin...</Text>
      </Box>
    );
  }

  const projectOptions = projects.map(p => ({ label: `${p.name} (${p.key})`, value: p.key }));
  const reqTypeOptions = requestTypes.map(r => ({ label: r.name, value: r.id }));
  const selectedProjectOpt = projectOptions.find(o => o.value === projectKey) || null;
  const selectedReqTypeOpt = reqTypeOptions.find(o => o.value === requestTypeId) || null;
  const selectedCategoryOpt = CATEGORIES.find(c => c.value === assetCategory) || CATEGORIES[0];

  return (
    <Box padding="space.300">
      <Stack space="space.300">
        <Heading as="h2">Fix It — Facilities QR Admin</Heading>

        {banner && (
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={banner.appearance}>{banner.text}</Lozenge>
          </Inline>
        )}

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Heading as="h3">1. Site Setup (Target JSM Space & Request Type)</Heading>
            <Label labelFor="proj-select">JSM Project</Label>
            <Select
              inputId="proj-select"
              options={projectOptions}
              value={selectedProjectOpt}
              onChange={handleProjectChange}
              placeholder="Select a JSM project"
            />
            <Label labelFor="req-select">Request Type</Label>
            <Select
              inputId="req-select"
              options={reqTypeOptions}
              value={selectedReqTypeOpt}
              onChange={(opt) => setRequestTypeId(opt?.value || '')}
              placeholder="Select a request type"
            />
            <Inline space="space.150">
              <Button appearance="primary" isLoading={savingCfg} onClick={handleSaveConfig}>
                Save Setup
              </Button>
            </Inline>
          </Stack>
        </Box>

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Heading as="h3">2. Register Asset & Demo Data</Heading>
            <Label labelFor="asset-id">Asset ID (optional slug, e.g. projector-204)</Label>
            <Textfield
              id="asset-id"
              value={assetIdInput}
              onChange={(e) => setAssetIdInput(e.target.value)}
              placeholder="projector-204"
            />
            <Label labelFor="asset-name">Asset Name</Label>
            <Textfield
              id="asset-name"
              value={assetName}
              onChange={(e) => setAssetName(e.target.value)}
              placeholder="Projector Room 204"
            />
            <Label labelFor="asset-loc">Location</Label>
            <Textfield
              id="asset-loc"
              value={assetLocation}
              onChange={(e) => setAssetLocation(e.target.value)}
              placeholder="Block A, 2nd Floor"
            />
            <Label labelFor="asset-cat">Category</Label>
            <Select
              inputId="asset-cat"
              options={CATEGORIES}
              value={selectedCategoryOpt}
              onChange={(opt) => setAssetCategory(opt?.value || 'general')}
            />
            <Inline space="space.150">
              <Button appearance="primary" isLoading={savingAsset} onClick={handleRegisterAsset}>
                Register Asset
              </Button>
              <Button appearance="subtle" isLoading={loadingDemo} onClick={handleLoadDemo}>
                Load demo data
              </Button>
            </Inline>
          </Stack>
        </Box>

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Heading as="h3">3. Registered Assets ({assets.length})</Heading>
            {assets.length === 0 ? (
              <Text>No assets registered yet. Click "Load demo data" or register an asset above.</Text>
            ) : (
              assets.map((item) => (
                <Box key={item.id} padding="space.150" backgroundColor="color.background.input">
                  <Stack space="space.075">
                    <Inline space="space.100" alignBlock="center">
                      <Text as="strong">{item.name}</Text>
                      <Lozenge>{item.category}</Lozenge>
                      {item.openTicket && (
                        <Lozenge appearance="moved">
                          Open: {item.openTicket} ({item.openCount})
                        </Lozenge>
                      )}
                    </Inline>
                    <Text>ID: {item.id} • {item.location}</Text>
                    <Inline space="space.200">
                      <Link href={item.printUrl} openNewTab>
                        Print QR Sticker
                      </Link>
                      <Link href={item.reportUrl} openNewTab>
                        Open Report Form
                      </Link>
                    </Inline>
                  </Stack>
                </Box>
              ))
            )}
          </Stack>
        </Box>
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
