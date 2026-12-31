'use client';

import { FormulaFields } from './CaptureRulesStudioPanel';
import { Checkbox } from '@archwayai/ui/ui';

import { SettingsLoading } from './SettingsRows';
import { useCallback, useEffect, useState } from 'react';
import {SettingsPanel} from './Settings';
import {PageActions} from '@archwayai/ui/frame';
import {Button, DataTable, Tabs, TabsList, TabsTrigger} from '@archwayai/ui/ui';
import { Zap } from 'lucide-react';
import { slugify } from '@archwayai/crm-contracts';
import { formatHumanLabel } from '@/lib/format';
import {
  applyMergedConfigPack,
  canRequireCustomField,
  mergeCustomObjectIntoPack,
  mergeFieldIntoPack,
  type MutableConfigPack,
} from '@/lib/config-pack-merge';
import { extractFieldSelectOptions, parseSelectOptionsCsv } from '@/lib/record-custom-fields';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';

const CUSTOM_FIELD_TYPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'text', label: 'Text' },
  { value: 'money', label: 'Money (cents)' },
  { value: 'number', label: 'Number' },
  { value: 'select', label: 'Select' },
  { value: 'date', label: 'Date' },
  { value: 'boolean', label: 'Boolean' },
  { value: 'email', label: 'Email' },
  { value: 'url', label: 'URL' },
];

interface FieldMeta {
  slug: string;
  label: string;
  field_type: string;
  is_required?: boolean;
  is_unique?: boolean;
  is_indexed?: boolean;
  options?: string[];
  config_json?: { options?: string[] } | null;
}

interface ObjectMeta {
  slug: string;
  singular_name: string;
  plural_name: string;
  kind: 'standard' | 'custom';
  fields?: FieldMeta[];
  validation_rules_json?: unknown[];
}

export function WorkspaceStudioPanel() {
  const [objects, setObjects] = useState<ObjectMeta[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [objSingular, setObjSingular] = useState('');
  const [objPlural, setObjPlural] = useState('');
  const [objSlug, setObjSlug] = useState('');

  const [targetObjSlug, setTargetObjSlug] = useState('');
  const [fieldLabel, setFieldLabel] = useState('');
  const [fieldSlug, setFieldSlug] = useState('');
  const [fieldType, setFieldType] = useState('text');
  const [fieldOptions, setFieldOptions] = useState('');
  const [fieldRequired, setFieldRequired] = useState(false);
  const [fieldUnique, setFieldUnique] = useState(false);
  const [fieldIndexed, setFieldIndexed] = useState(true);


  const [panel,setPanel] = useState<'object'|'field'|null>(null);
  const [loading,setLoading] = useState(true);
  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/crm/metadata');
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.objects)) throw new Error();
      const order = ['company', 'person', 'deal'];
      const rank = (object: ObjectMeta) => order.includes(object.slug) ? order.indexOf(object.slug) : order.length;
      const sorted = [...data.objects].sort((a, b) => rank(a) - rank(b));
      setObjects(sorted);
      setTargetObjSlug(current => current || sorted[0]?.slug || '');
      setErrorMsg(null);
    } catch {
      setErrorMsg('Could not load settings. Try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const applyConfigMutation = async (
    mutate: (currentPack: unknown) => { ok: true; pack: MutableConfigPack } | { ok: false; error: string },
    successMsg: string,
  ) => {
    setBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const result = await applyMergedConfigPack({ mutate });
      if (!result.ok) {
        setErrorMsg(result.error);
        return false;
      }
      setNotice(successMsg);
      await loadData();
      return true;
    } catch {
      setErrorMsg('Save could not be confirmed. Check the list before trying again.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCustomObject = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = slugify(objSlug || objSingular, { prefix: 'x', maxLength: 62 });
    if (!objSingular.trim() || slug.length < 2) {
      setErrorMsg('Enter a singular name and valid short name.');
      return;
    }
    if (objects.some(o=>o.slug === slug)) return setErrorMsg('This short name is already in use. Choose another.');
    const plural = objPlural.trim() || `${objSingular.trim()}s`;
    const newObj: ObjectMeta = {
      slug,
      singular_name: objSingular.trim(),
      plural_name: plural,
      kind: 'custom',
      fields: [{ slug: 'name', label: 'Name', field_type: 'text', is_required: true, is_indexed: true }],
    };
    const ok = await applyConfigMutation(
      (currentPack) =>
        mergeCustomObjectIntoPack(currentPack, {
          slug: newObj.slug,
          singular_name: newObj.singular_name,
          plural_name: newObj.plural_name,
          kind: 'custom',
          fields: [
            {
              slug: 'name',
              label: 'Name',
              field_type: 'text',
              is_required: true,
              is_unique: false,
              is_indexed: true,
              pii_class: 'none',
            },
          ],
          validation_rules: [],
        }),
      `Created custom object "${plural}"`,
    );
    if (ok) {
      setPanel(null);
      setObjects((prev) => [...prev.filter((o) => o.slug !== newObj.slug), newObj]);
      setTargetObjSlug(newObj.slug);
      setObjSingular('');
      setObjPlural('');
      setObjSlug('');
    }
  };

  const handleAddField = async (e: React.FormEvent) => {
    e.preventDefault();
    const obj = objects.find((o) => o.slug === targetObjSlug);
    const fSlug = slugify(fieldSlug || fieldLabel, { prefix: 'x', maxLength: 62 });
    if (!obj || !fieldLabel.trim() || fSlug.length < 2) {
      setErrorMsg('Select a record type and provide a valid field label and short name.');
      return;
    }
    if (obj.fields?.some(f=>f.slug === fSlug)) return setErrorMsg('This field already exists. Choose another short name. Existing values have not changed.');
    const selectOptions = fieldType === 'select' ? parseSelectOptionsCsv(fieldOptions) : [];
    if (fieldType === 'select' && selectOptions.length === 0) {
      setErrorMsg('Enter at least one choice (comma-separated) for a select field.');
      return;
    }
    const allowRequiredAndUnique = canRequireCustomField(obj);
    const nextField = {
      slug: fSlug,
      label: fieldLabel.trim(),
      field_type: fieldType,
      is_required: allowRequiredAndUnique ? fieldRequired : false,
      is_unique: allowRequiredAndUnique ? fieldUnique : false,
      is_indexed: fieldIndexed,
      pii_class: 'none',
      ...(fieldType === 'select' ? { options: selectOptions } : {}),
    };
    const ok = await applyConfigMutation(
      (currentPack) =>
        mergeFieldIntoPack(
          currentPack,
          {
            slug: obj.slug,
            singular_name: obj.singular_name,
            plural_name: obj.plural_name,
            kind: obj.kind,
          },
          nextField,
        ),
      `Added field "${fieldLabel.trim()}" to ${obj.plural_name}`,
    );
    if (ok) {
      setPanel(null);
      const localField: FieldMeta = {
        ...nextField,
        ...(fieldType === 'select' ? { config_json: { options: selectOptions } } : {}),
      };
      setObjects(prev => prev.map(o => o.slug !== obj.slug || o.fields?.some(f=>f.slug===fSlug) ? o : {...o, fields:[...(o.fields ?? []), localField]}));
      setFieldLabel('');
      setFieldSlug('');
      setFieldOptions('');
      setFieldRequired(false);
      setFieldUnique(false);
    }
  };
  const selected = objects.find(o=>o.slug === targetObjSlug);
  const selectedAllowsCustomConstraints = canRequireCustomField(selected);
  const flag = (value?:boolean) => value == null ? '—' : value ? 'Yes' : 'No';
  const open = (kind:'field'|'object') => {
    setErrorMsg(null); setNotice(null);
    setFieldLabel(''); setFieldSlug(''); setFieldType('text'); setFieldOptions(''); setFieldRequired(false); setFieldUnique(false); setFieldIndexed(true);
    setObjSingular(''); setObjPlural(''); setObjSlug(''); setPanel(kind);
  };
  return <>
    <PageActions title="Fields and objects">
      <Button variant={selected || panel ? 'secondary':'ink'} disabled={!!panel || loading} onClick={()=>open('object')}>New record type</Button>
      {selected && <Button variant={panel ? 'secondary':'ink'} disabled={!!panel || loading} onClick={()=>open('field')}>New field</Button>}
    </PageActions>
    {notice && <p role="status">{notice}</p>}
    {!panel && errorMsg && <div role="alert">{errorMsg} <Button variant="secondary" onClick={()=>void loadData()}>Try again</Button></div>}
    {loading ? <SettingsLoading label="Fields" /> : selected && <>
      <Tabs value={selected.slug} onValueChange={setTargetObjSlug}>
        <TabsList variant="page" aria-label="Record types">{objects.map(o=><TabsTrigger key={o.slug} value={o.slug} disabled={!!panel}>{o.plural_name} {o.fields?.length ? o.fields.length : ''}</TabsTrigger>)}</TabsList>
      </Tabs>
      {selected.fields?.length ? <DataTable label="Fields" rows={selected.fields} rowId={row=>row.slug} columns={[
        {id:'name',label:'Field',phone:'primary',cell:f=>f.label},
        {id:'kind',label:'Kind',phone:'secondary',cell:f=>{
          if (f.field_type === 'boolean') return 'Yes or no';
          if (f.field_type === 'select') {
            const opts = extractFieldSelectOptions(f);
            return opts.length ? `Select (${opts.length})` : 'Select';
          }
          return formatHumanLabel(f.field_type);
        }},
        {id:'required',label:'Required',phone:'extra',cell:f=>flag(f.is_required)},
        {id:'search',label:'Searchable', phone:'extra',cell:f=>flag(f.is_indexed)},
        {id:'creator',label:'Made by', phone:'extra',cell:()=> '—'},
      ]}/> : <p>No fields listed for {selected.plural_name}</p>}
      {!panel && <FormulaFields/>}
    </>}
    {panel && <SettingsPanel stackActions={panel==='field'} title={panel === 'object' ? 'New record type':'Field on '+selected?.plural_name} action={panel==='field'?'Add field':'Create'} busy={busy}
      dirty={Boolean(objSingular || objPlural || objSlug || fieldLabel || fieldSlug || fieldType !== 'text' || fieldOptions || fieldRequired || fieldUnique || !fieldIndexed)}
      close={()=>{setPanel(null);setErrorMsg(null);}} error={errorMsg} submit={panel === 'object' ? handleCreateCustomObject : handleAddField}>
      {panel === 'object' ? <>
        <p className="crm-help">It gets its own list, record page and search.</p>
          <div className="crm-paired-fields">
          <div className="crm-form-field">
            <label htmlFor="studio-obj-singular" className="crm-form-label">One of them</label>
            <input
              id="studio-obj-singular"
              className="crm-input"
              required
              placeholder="e.g. Contract"
              value={objSingular}
              onChange={(e) => {
                setObjSingular(e.target.value);
                if (!objSlug || objSlug === slugify(objSingular, {prefix:"x",maxLength:62})) setObjSlug(slugify(e.target.value, { prefix: 'x', maxLength: 62 }));
              }}
            />
          </div>
            <div className="crm-form-field">
              <label htmlFor="studio-obj-plural" className="crm-form-label">Many of them</label>
              <input
                id="studio-obj-plural"
                className="crm-input"
                placeholder="e.g. Contracts"
                value={objPlural}
                onChange={(e) => setObjPlural(e.target.value)}
              />
            </div>
            <div className="crm-form-field" style={{gridColumn:"1/-1"}}>
              <label htmlFor="studio-obj-slug" className="crm-form-label">Short name in web addresses</label>
              <input
                id="studio-obj-slug"
                className="crm-input crm-mono"
                required
                placeholder="e.g. distributor_agreement"
                value={objSlug}
                onChange={(e) => setObjSlug(e.target.value)}
              />
            </div>
          </div>
      </> : <>

          <div className="crm-setting-stack">
            <div className="crm-form-field">
              <label htmlFor="studio-field-label" className="crm-form-label">Name</label>
              <input
                id="studio-field-label"
                className="crm-input"
                required
                placeholder="e.g. Renewal Value"
                value={fieldLabel}
                onChange={(e) => {
                  setFieldLabel(e.target.value);
                  if (!fieldSlug || fieldSlug === slugify(fieldLabel,{prefix:"x",maxLength:62})) setFieldSlug(slugify(e.target.value, { prefix: 'x', maxLength: 62 }));
                }}
              />
            </div>
            <div className="crm-form-field">
              <label htmlFor="studio-field-slug" className="crm-form-label">Short name</label>
              <input
                id="studio-field-slug"
                className="crm-input crm-mono"
                required
                placeholder="e.g. renewal_value"
                value={fieldSlug}
                onChange={(e) => setFieldSlug(e.target.value)}
              />
            </div>
          </div>
          <div className="crm-setting-stack">
            <div className="crm-form-field">
              <label htmlFor="studio-field-type" className="crm-form-label">Type</label>
              <CrmSelect
                id="studio-field-type"
                ariaLabel="Type"
                value={fieldType}
                options={CUSTOM_FIELD_TYPE_OPTIONS}
                onChange={setFieldType}
              />
            </div>
            {fieldType === 'select' && (
              <div className="crm-form-field">
                <label htmlFor="studio-field-options" className="crm-form-label">Choices (comma-separated)</label>
                <input
                  id="studio-field-options"
                  className="crm-input"
                  required
                  placeholder="e.g. Enterprise, Mid-Market, SMB"
                  value={fieldOptions}
                  onChange={(e) => setFieldOptions(e.target.value)}
                />
              </div>
            )}
            <div style={{ display:'grid', gap:'.625rem' }}>
              {selectedAllowsCustomConstraints ? (
                <>
                  <label className="crm-checkbox-label" style={{ fontSize: '0.75rem' }}>
                    <Checkbox checked={fieldRequired} onCheckedChange={checked => setFieldRequired(checked === true)} />
                    Required
                  </label>
                  <label className="crm-checkbox-label" style={{ fontSize: '0.75rem' }}>
                    <Checkbox checked={fieldUnique} onCheckedChange={checked => setFieldUnique(checked === true)} />
                    Unique (can match CSV imports)
                  </label>
                </>
              ) : (
                <p className="crm-dim" style={{ margin: 0 }}>Custom fields on standard objects are optional.</p>
              )}
              <label className="crm-checkbox-label" style={{ fontSize: '0.75rem' }}>
                <Checkbox checked={fieldIndexed} onCheckedChange={checked => setFieldIndexed(checked === true)} />
                Searchable
              </label>
            </div>
          </div>
      </>}
      <p className="crm-dim">The short name cannot be changed later.</p>
    </SettingsPanel>}
  </>;
}
