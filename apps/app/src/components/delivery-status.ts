import { formatHumanLabel } from '@/lib/format';

export function deliveryStatusLabel(status: string) {
  if (!status.trim()) return 'Unconfirmed';
  return status.toLowerCase() === 'sent' ? 'Sent' : formatHumanLabel(status);
}
