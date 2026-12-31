import { defineMiddleware } from 'astro:middleware';

const PUBLIC_CACHEABLE_PATHS = new Set([
  '/',
  '/llms.txt',
  '/q/demo',
  '/apply/demo',
  '/book/demo',
  '/estimate/demo',
]);

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await next();
  const pathname = context.url.pathname;
  const isEmbedPortal =
    (pathname.startsWith('/apply/') ||
      pathname.startsWith('/book/') ||
      pathname.startsWith('/q/') ||
      pathname.startsWith('/estimate/')) &&
    context.url.searchParams.get('embed') === '1';

  response.headers.set('X-Content-Type-Options', 'nosniff');
  if (isEmbedPortal) {
    response.headers.set('Content-Security-Policy', 'frame-ancestors https: http://localhost:* http://127.0.0.1:*');
  } else {
    response.headers.set('X-Frame-Options', 'DENY');
  }
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  if (!response.headers.has('Cache-Control')) {
    if (context.request.method === 'GET' && PUBLIC_CACHEABLE_PATHS.has(pathname) && !isEmbedPortal) {
      response.headers.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    } else if (!pathname.startsWith('/_astro/')) {
      response.headers.set('Cache-Control', 'private, no-store');
    }
  }
  return response;
});
