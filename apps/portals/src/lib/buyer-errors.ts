const labels: Record<string, string> = {
  first_name: 'First name', last_name: 'Last name', email: 'Work email',
  guest_name: 'Your name', guest_email: 'Email', company_name: 'Company name',
  slot_start_at: 'Meeting time', duration_minutes: 'Meeting length',
  signer_email: 'Work email', signer_name: 'Full name', payer_email: 'Billing email',
  po_number: 'Purchase order', package_id: 'Package', quantity: 'Quantity',
  message: 'Message', notes: 'Notes', website: 'Company website',
};

// The API sends validation issues as a JSON array inside error.message.
export function buyerError(message?: string) {
  if (!message?.trim().startsWith('[')) return message;
  const fallback = 'Check the entered details and try again.';
  try {
    const issues = JSON.parse(message);
    if (!Array.isArray(issues) || !issues.length) return fallback;
    const errors = issues.map(issue => {
      const field = issue.path?.at(-1);
      if (typeof field !== 'string' || !Object.hasOwn(labels, field)) return fallback;
      if (field.endsWith('email')) return `Enter a valid ${labels[field]!.toLowerCase()} address.`;
      if (issue.code === 'too_big' && Number.isInteger(issue.maximum) && issue.type === 'string') {
        return `${labels[field]} must be ${issue.maximum} characters or fewer.`;
      }
      return `Check the ${labels[field]!.toLowerCase()} field.`;
    });
    return [...new Set(errors)].join(' ');
  } catch {
    return fallback;
  }
}
