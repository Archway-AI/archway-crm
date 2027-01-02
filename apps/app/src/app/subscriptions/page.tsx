import { SubscriptionsAndNdrPanel } from '@/components/SubscriptionsAndNdrPanel';

export const dynamic = 'force-dynamic';

export default function SubscriptionsPage() {
  return (
    <div className="crm-page">
      <SubscriptionsAndNdrPanel mode="org" />
    </div>
  );
}
