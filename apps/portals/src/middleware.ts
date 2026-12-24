import { defineMiddleware } from 'astro:middleware';

const PUBLIC_CACHEABLE_PATHS = new Set([
  '/',
  '/llms.txt',
  '/q/demo',
  '/apply/demo',
  '/book/demo',
]);

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await next();
  const pathname = context.url.pathname;
  const isEmbedLeadForm = pathname.startsWith('/apply/') && context.url.searchParams.get('embed') === '1';

  response.headers.set('X-Content-Type-Options', 'nosniff');
  if (isEmbedLeadForm) {
    response.headers.set('Content-Security-Policy', 'frame-ancestors https: http://localhost:* http://127.0.0.1:*');
  } else {
    response.headers.set('X-Frame-Options', 'DENY');
  }
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  if (!response.headers.has('Cache-Control')) {
    if (context.request.method === 'GET' && PUBLIC_CACHEABLE_PATHS.has(pathname) && !isEmbedLeadForm) {
      response.headers.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    } else if (!pathname.startsWith('/_astro/')) {
      response.headers.set('Cache-Control', 'private, no-store');
    }
  }
  return response;
});
