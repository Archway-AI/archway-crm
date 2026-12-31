// Only the server knows whether the current actor may reveal a provider key.
export function publicGovernanceData(data: unknown) {
  return JSON.parse(
    JSON.stringify(data, (key, value) => {
      if (key.startsWith('signing_secret') && key !== 'signing_secret_prefix') return undefined;
      if (value && typeof value.signing_secret === 'string' && value.provider) {
        return { ...value, canReveal: Boolean(value.signing_secret) };
      }
      return value;
    }),
  );
}
