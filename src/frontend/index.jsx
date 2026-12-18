import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Select,
  Stack,
  Text,
  Textfield
} from '@forge/react';
import { invoke } from '@forge/bridge';

const CATEGORIES = [
  { label: 'RO water purifier', value: 'ro_water_purifier' },
  { label: 'Mess', value: 'mess' },
  { label: 'Lift', value: 'lift' },
  { label: 'Fan or AC', value: 'fan_or_ac' },
  { label: 'Wi-Fi', value: 'wifi' },
  { label: 'Washroom', value: 'washroom' },
  { label: 'Inverter or generator', value: 'inverter_or_generator' },
  { label: 'Printer', value: 'printer' },
  { label: 'Projector', value: 'projector' }
];

const App = () => {
  const [loading, setLoading] = useState(true);
  const [quickSettingUp, setQuickSettingUp] = useState(false);
  const [setupComplete, setSetupComplete] = useState(false);
  const [noProjectError, setNoProjectError] = useState(false);

  const [savingCfg, setSavingCfg] = useState(false);
  const [savingAsset, setSavingAsset] = useState(false);
  const [loadingDemo, setLoadingDemo] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [banner, setBanner] = useState(null);
  const [copiedId, setCopiedId] = useState(null);

  const [projects, setProjects] = useState([]);
  const [requestTypes, setRequestTypes] = useState([]);
  const [projectKey, setProjectKey] = useState('');
  const [requestTypeId, setRequestTypeId] = useState('');

  const [assetName, setAssetName] = useState('');
  const [assetLocation, setAssetLocation] = useState('');
  const [assetCategory, setAssetCategory] = useState('ro_water_purifier');
  const [assets, setAssets] = useState([]);

  async function loadInitial() {
    setLoading(true);
    try {
      const state = await invoke('getAdminState');
      const nextProjects = state.projects || [];
      setProjects(nextProjects);
      setRequestTypes(state.requestTypes || []);
      setProjectKey(state.cfg?.projectKey || '');
      setRequestTypeId(state.cfg?.requestTypeId || '');
      setAssets(state.assets || []);
      setSetupComplete(Boolean(state.cfg?.saved));
      setNoProjectError(nextProjects.length === 0 && state.hasServiceProject === false);
    } catch (err) {
      setBanner({ appearance: 'error', text: err.message || 'Could not load Fix It.' });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadInitial();
  }, []);

  async function handleQuickSetup() {
    setQuickSettingUp(true);
    setBanner(null);
    setNoProjectError(false);
    try {
      const res = await invoke('quickSetup');
      if (!res?.ok) {
        if (res?.reason === 'NO_JSM_PROJECT') {
          setNoProjectError(true);
          setSetupComplete(false);
        } else {
          setBanner({ appearance: 'error', text: res?.error || 'Quick Setup could not complete.' });
        }
        return;
      }
      setProjects(res.projects || projects);
      setRequestTypes(res.requestTypes || requestTypes);
      setProjectKey(res.cfg?.projectKey || '');
      setRequestTypeId(res.cfg?.requestTypeId || '');
      setAssets(res.assets || []);
      setSetupComplete(true);
      setBanner({
        appearance: 'success',
        text: `Setup complete: connected to ${res.cfg?.projectKey} with ${res.count || 5} campus demo assets.`
      });
    } catch (err) {
      setBanner({ appearance: 'error', text: err.message || 'Quick Setup failed.' });
    } finally {
      setQuickSettingUp(false);
    }
  }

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
        setBanner({ appearance: 'error', text: res.error });
      } else {
        setSetupComplete(true);
        setBanner({
          appearance: 'success',
          text: `Saved setup for ${projectKey}.`
        });
      }
    } catch (err) {
      setBanner({ appearance: 'error', text: err.message || 'Could not save setup.' });
    } finally {
      setSavingCfg(false);
    }
  }

  async function handleRegisterAsset() {
    setSavingAsset(true);
    setBanner(null);
    try {
      const res = await invoke('registerAsset', {
        name: assetName,
        location: assetLocation,
        category: assetCategory
      });
      if (!res.ok) {
        setBanner({ appearance: 'error', text: res.error });
      } else {
        setAssets(res.assets || []);
        setAssetName('');
        setAssetLocation('');
        setBanner({ appearance: 'success', text: `Added "${res.asset.name}".` });
      }
    } catch (err) {
      setBanner({ appearance: 'error', text: err.message || 'Could not add asset.' });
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
      setBanner({ appearance: 'success', text: `Loaded ${res.count} demo assets.` });
    } catch (err) {
      setBanner({ appearance: 'error', text: err.message || 'Could not load demo assets.' });
    } finally {
      setLoadingDemo(false);
    }
  }

  async function handleCopyReportLink(item) {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(item.reportUrl);
        setCopiedId(item.id);
        setTimeout(() => setCopiedId(null), 2000);
      } else {
        setBanner({ appearance: 'info', text: `Report link: ${item.reportUrl}` });
      }
    } catch {
      setBanner({ appearance: 'info', text: `Report link: ${item.reportUrl}` });
    }
  }

  if (loading) {
    return (
      <Box padding="space.300">
        <Text>Loading Fix It...</Text>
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
        <Inline space="space.150" alignBlock="center">
          <Heading as="h2">Fix It</Heading>
          {setupComplete && <Lozenge appearance="success">Setup complete</Lozenge>}
        </Inline>

        {banner && (
          <SectionMessage appearance={banner.appearance}>
            <Text>{banner.text}</Text>
          </SectionMessage>
        )}

        {noProjectError && (
          <SectionMessage appearance="warning" title="No Jira Service Management project found">
            <Stack space="space.075">
              <Text>1. Open Projects in Jira and click Create project.</Text>
              <Text>2. Choose Service Management (for example, Facilities or General service management).</Text>
              <Text>3. Come back here and click Quick Setup.</Text>
            </Stack>
          </SectionMessage>
        )}

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Heading as="h3">Quick Setup</Heading>
            <Text>
              Connects to your first service desk, saves the default setup, and loads sample campus assets.
            </Text>
            <Inline space="space.150" alignBlock="center">
              <Button appearance="primary" isLoading={quickSettingUp} onClick={handleQuickSetup}>
                Quick Setup
              </Button>
              {projectKey && <Text>Space: {projectKey}</Text>}
            </Inline>
          </Stack>
        </Box>

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Heading as="h3">Add asset</Heading>
            <Label labelFor="asset-name">Name</Label>
            <Textfield
              id="asset-name"
              value={assetName}
              onChange={(e) => setAssetName(e.target.value)}
              placeholder="Hostel B RO purifier"
            />
            <Label labelFor="asset-loc">Location</Label>
            <Textfield
              id="asset-loc"
              value={assetLocation}
              onChange={(e) => setAssetLocation(e.target.value)}
              placeholder="Hostel B, Ground Floor"
            />
            <Label labelFor="asset-cat">Category</Label>
            <Select
              inputId="asset-cat"
              options={CATEGORIES}
              value={selectedCategoryOpt}
              onChange={(opt) => setAssetCategory(opt?.value || 'ro_water_purifier')}
            />
            <Inline space="space.150">
              <Button appearance="primary" isLoading={savingAsset} onClick={handleRegisterAsset}>
                Add asset
              </Button>
            </Inline>
          </Stack>
        </Box>

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Heading as="h3">Assets ({assets.length})</Heading>
            {assets.length === 0 ? (
              <Text>No assets yet. Click Quick Setup above or add an asset.</Text>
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
                    <Text>{item.location}</Text>
                    <Inline space="space.150" alignBlock="center">
                      <Link href={item.printUrl} openNewTab>
                        Print sticker
                      </Link>
                      <Button appearance="subtle" onClick={() => handleCopyReportLink(item)}>
                        {copiedId === item.id ? 'Copied' : 'Copy report link'}
                      </Button>
                    </Inline>
                  </Stack>
                </Box>
              ))
            )}
          </Stack>
        </Box>

        <Box padding="space.200" backgroundColor="color.background.neutral.subtle">
          <Stack space="space.150">
            <Inline space="space.150" alignBlock="center">
              <Heading as="h3">Advanced</Heading>
              <Button appearance="subtle" onClick={() => setShowAdvanced((v) => !v)}>
                {showAdvanced ? 'Hide' : 'Show'}
              </Button>
            </Inline>

            {showAdvanced && (
              <Stack space="space.150">
                <Label labelFor="proj-select">Service project</Label>
                <Select
                  inputId="proj-select"
                  options={projectOptions}
                  value={selectedProjectOpt}
                  onChange={handleProjectChange}
                  placeholder="Select a service project"
                />
                <Label labelFor="req-select">Request type</Label>
                <Select
                  inputId="req-select"
                  options={reqTypeOptions}
                  value={selectedReqTypeOpt}
                  onChange={(opt) => setRequestTypeId(opt?.value || '')}
                  placeholder="Select a request type"
                />
                <Inline space="space.150">
                  <Button appearance="primary" isLoading={savingCfg} onClick={handleSaveConfig}>
                    Save setup
                  </Button>
                  <Button appearance="subtle" isLoading={loadingDemo} onClick={handleLoadDemo}>
                    Load demo assets
                  </Button>
                </Inline>
                <Text>
                  Signing keys and thresholds are managed via Forge environment variables on the deployment.
                </Text>
              </Stack>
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