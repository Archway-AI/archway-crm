function redirect(location: string) {
  return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

export function organizationArrival(query: URLSearchParams, consoleUrl?: string, currentOrg?: string) {
  if (!consoleUrl) {
    return new Response('CRM could not check your organization. Return to Console and try again.', {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const ids = query.getAll('org_id');
  const requested = ids[0];
  if (ids.length !== 1 || !requested?.trim() || requested.length > 128) {
    return unavailable(consoleUrl);
  }
  if (currentOrg === requested) return redirect('/today');
  if (query.has('resumed')) return unavailable(consoleUrl);

  // Let Console choose the account once. A return link never sets the CRM organization.
  const selection = new URLSearchParams({ org_id: requested, resumed: '1' });
  const login = new URLSearchParams({ returnTo: '/?' + selection });
  return redirect('/api/auth/sign-in?' + login);
}

function unavailable(consoleUrl: string) {
  return redirect(new URL('/apps?launch=unavailable', consoleUrl).href);
}

// On a cancelled account switch, Today could still show the previous workspace.
export function afterConsoleCallback(response: Response, consoleUrl: string, couldOpenWorkspace: boolean) {
  if (couldOpenWorkspace && !response.headers.has('Set-Cookie') && response.headers.get('Location')?.startsWith('/today?auth=')) {
    return redirect(new URL('/apps?launch=retry', consoleUrl).href);
  }
  return response;
}
