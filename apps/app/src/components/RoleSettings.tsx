'use client';

import {CrmSelect} from './CrmSelect';
import {useState} from 'react';
import {Card, CardHeader, CardTitle, CardDescription} from '@archwayai/ui/ui';
import {PageActions} from '@archwayai/ui/frame';
import {RolesAndRulesPanel} from './RolesAndRulesPanel';
import {SectionTabs} from './Settings';
import {ChannelPolicySection, AgentAutonomySection, DeletedItemsSection} from './GovernancePoliciesPanel';
import {EnterpriseAdminPanel} from './EnterpriseAdminPanel';

const tabs = ['Roles','Who can change what','Teams and areas','Sign-in','Archived'];
export function RoleSettings({initial}:{initial?:string}) {
  const [tab,select] = useState(initial && tabs.includes(initial) ? initial : 'Roles');
  return <>
    <SectionTabs label="Roles" value={tab} select={select} items={tabs}/>
    {tab==='Roles' && <RolesAndRulesPanel mode="rbac" sectionPicker={
      <div className="crm-form-field">
        <label htmlFor="role-section">Section</label>
        <CrmSelect id="role-section" ariaLabel="Section" value={tab} onChange={select}
          options={tabs.map(value => ({value, label:value}))}/>
      </div>
    }/>}
    {tab==='Who can change what' && <><ChannelPolicySection/><AgentAutonomySection/></>}
    {tab==='Teams and areas' && <EnterpriseAdminPanel key="teams" page="teams" deferLoad={false}/>}
    {tab==='Sign-in' && <>
      <PageActions title="Roles"><></></PageActions>
      <EnterpriseAdminPanel key="sso" page="sso_scim" deferLoad={false}/>
      <Card className="crm-identity-card crm-extension">
        <CardHeader><CardTitle>Browser extension</CardTitle><CardDescription>Save a company or person from a web page</CardDescription></CardHeader>
        <details><summary><span>Archway CRM for Chrome, Arc and Brave<small>Uses your own access</small></span><span className="crm-btn">Get it</span></summary><EnterpriseAdminPanel page="clipper"/></details>
      </Card>
    </>}
    {tab==='Archived' && <><PageActions title="Roles"><></></PageActions><DeletedItemsSection/></>}
  </>;
}
