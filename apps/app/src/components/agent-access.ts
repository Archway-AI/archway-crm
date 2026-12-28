import { formatHumanLabel } from '@/lib/format';

export function agentStep(value: string) {
  return (
    (
      {
        shadow_mode: 'Suggests only',
        human_approved: 'Acts after a yes',
        bounded_autonomous: 'Acts within limits',
      } as Record<string, string>
    )[value] ?? 'Unknown'
  );
}
const permissions: Record<string, string> = {
  query_records: 'reads records',
  create_task: 'creates tasks',
  log_activity: 'logs activity',
  update_record: 'updates records',
  create_record: 'creates records',
  draft_email: 'drafts emails',
  send_email: 'sends emails',
};

export function toolNames(tools?: string[]) {
  if (!Array.isArray(tools)) return 'Tools unknown';
  const names = tools.map(tool => {
    const key = tool.replace(/^crm_/, '');
    return permissions[key] ?? formatHumanLabel(key);
  }).join(', ');
  return names ? names.charAt(0).toUpperCase() + names.slice(1) : 'No tools';
}
export function stepQuestion(name: string, step: string, tools?: string[]) {
  return step === 'bounded_autonomous'
    ? name + ' may act without asking within CRM rules. Allowed tools · ' + toolNames(tools) + '. Continue?'
    : name + ' may propose changes. A person must approve them first. Continue?';
}

export function restoreQuestion(name:string, rung:string, tools:string[], limit:number) {
  return 'Restore '+name+'? '+agentStep(rung)+'. It may use '+toolNames(tools)+' again, up to '+limit+' changes per hour.';
}
