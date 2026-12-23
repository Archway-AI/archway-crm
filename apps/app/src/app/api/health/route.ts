import { NextResponse } from 'next/server';

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: 'archway-crm-app',
    version: '1.8.0',
    apiConfigured: Boolean(process.env.CRM_API_URL),
  });
}
