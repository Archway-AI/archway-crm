export function Initials({ name }: { name: string }) {
  if (!name.trim() || /^(unassigned|unknown|name unavailable|[-—])$/i.test(name)) return null;
  return <span aria-hidden="true" className="crm-initials" title={name}>
    {name.trim().split(/\s+/).slice(0,2).map(word => word[0]).join('').toUpperCase()}
  </span>;
}
