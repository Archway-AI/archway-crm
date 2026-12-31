import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

export function Notice({ title, children, action, error = false, warning = false }: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  error?: boolean;
  warning?: boolean;
}) {
  return <div className="crm-subtle-banner crm-notice" data-warning={warning || undefined} role={error ? 'alert' : 'status'}>
    <TriangleAlert aria-hidden="true" size={16} />
    <div><strong>{title}</strong> {children}</div>
    {action}
  </div>;
}
