import { PageActions } from '@archwayai/ui/frame';
import { EmptyState } from '@archwayai/ui/ui';
import { LockKeyhole } from 'lucide-react';
import { ReadFailure } from '@/lib/crm-api';

export async function withReadState(render: () => Promise<React.ReactNode>) {
  try {
    return await render();
  } catch (error) {
    if (!(error instanceof ReadFailure)) throw error;
    if ([401, 403].includes(error.status)) {
      const home = process.env.ARCHWAY_CONSOLE_URL?.trim();
      return <section role="alert">
        <PageActions><a className="crm-btn" href="/today">Go to Today</a></PageActions>
        <EmptyState icon={<LockKeyhole/>} title="You do not have access to this page"
          description="Ask your administrator for access."
          secondaryLabel={home ? 'Console home' : undefined} secondaryHref={home || undefined}/>
      </section>;
    }
    const missing = error.status === 404;
    return <section role="alert">
      <h2>{missing ? 'This item is no longer available' : 'Could not load this page'}</h2>
      {missing ? <a href="/today">Go to Today</a> : <a className="crm-btn" href="">Try again</a>}
    </section>;
  }
}
