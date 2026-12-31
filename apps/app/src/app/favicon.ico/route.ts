import { ARCHWAY_MARK_PATH, BRAND_VIEW_BOX } from '@archwayai/ui/brand';

export const dynamic = 'force-static';

export function GET() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${BRAND_VIEW_BOX}">
    <style>:root{color-scheme:light dark}</style>
    <path fill="CanvasText" d="${ARCHWAY_MARK_PATH}"/>
  </svg>`;
  return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml' } });
}
