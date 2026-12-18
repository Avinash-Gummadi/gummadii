import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, isProActive, withLoginTokenRenewal, type UserClaims } from '@/lib/auth-util';
import { deleteProData, isProDataKind, PRO_DATA_MAX_BYTES, readProData, writeProData, type ProDataKind } from '@/lib/pro-data-store';

/**
 * Pro backup and sync for Bills (active Pro accounts in Azure only). Storage is decided by
 * lib/pro-data-store.ts (Blob today); this route never wakes Azure SQL: the plan comes from the
 * login token. Pro ended → 403 before any Storage call (no Azure use for Free or ended Pro).
 *
 * GET /api/pro-data/<kind>  (kind = company | records)
 *   200: the gzip bytes as uploaded, header ETag = version. 404 { error: 'not_found' }: none saved.
 *
 * PUT /api/pro-data/<kind>  body = gzip bytes (max 4 MB). Exactly one of:
 *     If-Match: <ETag the device last saw>   → saved only if nobody saved since;
 *     If-None-Match: *                       → saved only if nothing is saved yet.
 *   200 { etag } (also header ETag). 412 { error: 'changed' }: another device saved in between;
 *   download, merge, then try again with the new ETag.
 *
 * DELETE /api/pro-data/<kind>  If-Match: <ETag the device last saw>. Sent only when the device's
 *   data of that kind is empty. 200 { ok: true }. 412 { error: 'changed' }: saved or deleted by
 *   another device in between.
 *
 * 403 { error: 'not_pro' | 'pro_ended' | 'not_moved' }. Pro accounts still in Supabase (legacy
 * bridge, TEMP(legacy-pro)) keep the old Supabase data routes, strictly no Azure.
 */

type Context = { params: Promise<{ kind: string }> };

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

async function authorize(
    req: NextRequest,
    context: Context,
): Promise<{ claims: UserClaims; kind: ProDataKind } | NextResponse> {
    const { claims } = getUserClaims(req);
    if (!claims) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { kind } = await context.params;
    if (!isProDataKind(kind)) return NextResponse.json({ error: 'Unknown data kind' }, { status: 404 });

    if (claims.home !== 'azure') return NextResponse.json({ error: 'not_moved' }, { status: 403 });
    if (!isProActive(claims)) {
        return NextResponse.json({ error: claims.proUntil ? 'pro_ended' : 'not_pro' }, { status: 403 });
    }
    return { claims, kind };
}

async function handleGET(req: NextRequest, context: Context) {
    try {
        const auth = await authorize(req, context);
        if (auth instanceof NextResponse) return auth;

        const file = await readProData(auth.claims.userId, auth.kind);
        if (!file) return NextResponse.json({ error: 'not_found' }, { status: 404 });

        return new NextResponse(new Uint8Array(file.body), {
            status: 200,
            headers: {
                'Content-Type': 'application/gzip',
                ETag: file.etag,
                'Cache-Control': 'no-store',
            },
        });
    } catch (error) {
        console.error('[pro-data] GET error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

async function handlePUT(req: NextRequest, context: Context) {
    try {
        const auth = await authorize(req, context);
        if (auth instanceof NextResponse) return auth;

        const ifMatch = req.headers.get('if-match');
        const ifNoneMatch = req.headers.get('if-none-match');
        if ((ifMatch ? 1 : 0) + (ifNoneMatch ? 1 : 0) !== 1 || (ifNoneMatch && ifNoneMatch !== '*')) {
            return NextResponse.json({ error: 'Send If-Match: <etag> or If-None-Match: *' }, { status: 428 });
        }
        if (ifMatch && (ifMatch.length > 100 || ifMatch === '*')) {
            return NextResponse.json({ error: 'Invalid If-Match' }, { status: 400 });
        }

        const declaredLength = Number(req.headers.get('content-length') ?? 0);
        if (declaredLength > PRO_DATA_MAX_BYTES) {
            return NextResponse.json({ error: 'too_large' }, { status: 413 });
        }
        const body = new Uint8Array(await req.arrayBuffer());
        if (body.byteLength > PRO_DATA_MAX_BYTES) {
            return NextResponse.json({ error: 'too_large' }, { status: 413 });
        }
        if (body.byteLength < 2 || body[0] !== GZIP_MAGIC_0 || body[1] !== GZIP_MAGIC_1) {
            return NextResponse.json({ error: 'Body must be gzip data' }, { status: 400 });
        }

        const result = await writeProData(auth.claims.userId, auth.kind, body, ifMatch);
        if (!result.ok) return NextResponse.json({ error: 'changed' }, { status: 412 });

        return NextResponse.json({ etag: result.etag }, { status: 200, headers: { ETag: result.etag } });
    } catch (error) {
        console.error('[pro-data] PUT error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

async function handleDELETE(req: NextRequest, context: Context) {
    try {
        const auth = await authorize(req, context);
        if (auth instanceof NextResponse) return auth;

        const ifMatch = req.headers.get('if-match');
        if (!ifMatch || ifMatch === '*' || ifMatch.length > 100) {
            return NextResponse.json({ error: 'Send If-Match: <etag>' }, { status: 428 });
        }

        const result = await deleteProData(auth.claims.userId, auth.kind, ifMatch);
        if (!result.ok) return NextResponse.json({ error: 'changed' }, { status: 412 });

        return NextResponse.json({ ok: true }, { status: 200 });
    } catch (error) {
        console.error('[pro-data] DELETE error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

export const GET = withLoginTokenRenewal(handleGET);
export const PUT = withLoginTokenRenewal(handlePUT);
export const DELETE = withLoginTokenRenewal(handleDELETE);
