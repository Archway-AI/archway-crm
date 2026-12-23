import { NextResponse } from 'next/server';

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: 'archway-crm-app',
    version: '0.8.2',
    apiConfigured: Boolean(process.env.CRM_API_URL),
  });
}
