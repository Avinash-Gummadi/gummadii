'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useAdminCache } from '@/lib/admin-device-cache';
import ProPlanDialog, { type AccountPlan } from '../ProPlanDialog';

/**
 * Shows the users list saved in this browser. Opening or refreshing the page never queries
 * Azure SQL; only the Reload button does (GET /api/admin/azure/users), and its result is saved
 * here for next time.
 */

type UserRow = {
    id: number;
    /** Same as the Supabase users.id and the login token's userId (Azure sends it in upper case). */
    account_id?: string;
    name: string | null;
    email: string | null;
    mobile: string | null;
    referral_code: string;
    /** Referrer's account id. Copies saved before 2026-12-02 don't have it. */
    referred_by_account?: string | null;
    wallet_balance_paise: number;
    pro_plan?: 'monthly' | 'yearly' | null;
    pro_from?: string | null; // ISO date, UTC (004_pro_from.sql)
    pro_until?: string | null; // ISO date, UTC
    status: number;
    created_at: string; // ISO date, UTC (when the account moved to Azure)
};

type SavedPage = { users: UserRow[]; total: number; pageSize: number; fetchedAt: string };
type SavedUsers = { pages: Record<string, SavedPage> };

const STATUS: Record<number, { label: string; className: string }> = {
    1: { label: 'Active', className: 'bg-emerald-50 text-emerald-700' },
    2: { label: 'Blocked', className: 'bg-red-50 text-red-700' },
    3: { label: 'Deleted', className: 'bg-slate-100 text-slate-500' },
};

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const istDateTime = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
});

function proText(u: UserRow): string {
    if (!u.pro_plan || !u.pro_until) return '—';
    const now = Date.now();
    const until = new Date(u.pro_until);
    const from = u.pro_from ? new Date(u.pro_from) : null;
    const state = until.getTime() <= now ? ' (ended)' : from && from.getTime() > now ? ' (starts later)' : '';
    return `${u.pro_plan} · ${from ? `${istDateTime.format(from)} → ` : ''}${istDateTime.format(until)}${state}`;
}

export default function UsersView() {
    const [saved, save] = useAdminCache<SavedUsers>('azure-users');
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [editing, setEditing] = useState<UserRow | null>(null);

    /** After a Pro change: show the saved plan in this browser's copy (no reload needed). */
    function applyPlan(plan: AccountPlan) {
        const currentPage = saved?.pages?.[String(page)];
        if (!saved || !currentPage) return;
        save({
            pages: {
                ...saved.pages,
                [String(page)]: {
                    ...currentPage,
                    users: currentPage.users.map((u) =>
                        u.account_id?.toLowerCase() === plan.accountId
                            ? { ...u, pro_plan: plan.plan, pro_from: plan.from, pro_until: plan.until, status: plan.status }
                            : u,
                    ),
                },
            },
        });
    }

    const pages = saved?.pages ?? {};
    const current = pages[String(page)];
    // Total and page size come from the most recent Reload (on any page).
    const latest = Object.values(pages).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))[0];
    const total = latest?.total ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / (latest?.pageSize ?? 50)));

    async function reload() {
        setLoading(true);
        setError(null);
        try {
            const res = await fetch(`/api/admin/azure/users?page=${page}`, { cache: 'no-store' });
            if (res.status === 401) {
                window.location.href = '/admin/login'; // admin session expired
                return;
            }
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.detail || body.error || `HTTP ${res.status}`);
            save({
                pages: {
                    ...pages,
                    [String(page)]: {
                        users: body.users,
                        total: body.total,
                        pageSize: body.pageSize,
                        fetchedAt: body.fetchedAt,
                    },
                },
            });
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unknown error');
        } finally {
            setLoading(false);
        }
    }

    return (
        <div className="min-h-screen bg-slate-50 p-4 md:p-8">
            <div className="max-w-6xl mx-auto">
                <header className="flex flex-wrap justify-between items-end gap-4 mb-8">
                    <div>
                        <Link href="/admin" className="text-sm text-slate-500 hover:text-amber-700">
                            ← Dashboard
                        </Link>
                        <h1 className="text-3xl font-bold text-slate-900 mt-2">Users (Azure SQL)</h1>
                        <p className="text-slate-500">Accounts that moved to Azure (Pro, or a wallet top-up) · dbo.users</p>
                    </div>
                    <div className="text-right">
                        <button
                            type="button"
                            onClick={reload}
                            disabled={loading || saved === undefined}
                            className="bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white font-medium px-4 py-2 rounded-lg"
                        >
                            {loading ? 'Loading…' : 'Reload from Azure'}
                        </button>
                        <p className="text-xs text-slate-500 mt-2">
                            {loading
                                ? 'A paused database can take up to a minute to wake.'
                                : 'Reload wakes the database if it is paused.'}
                        </p>
                    </div>
                </header>

                {error && (
                    <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-6 mb-6">
                        <p className="font-semibold mb-2">Could not load users from Azure SQL</p>
                        <p className="font-mono text-sm break-words mb-4">{error}</p>
                        <p className="text-sm text-red-700">
                            Check the AZURE_SQL_* values in .env and that your IP is allowed in the Azure firewall.
                            {current && ' The list below is the copy saved earlier.'}
                        </p>
                    </div>
                )}

                {saved === undefined ? (
                    <p className="text-slate-500">Reading the copy saved on this device…</p>
                ) : !current ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-slate-500">
                        {page === 1
                            ? 'Nothing saved on this device yet. Click “Reload from Azure” to load the users.'
                            : `Page ${page} isn't saved on this device. Click “Reload from Azure” to load it.`}
                    </div>
                ) : (
                    <>
                        <p className="text-sm text-slate-500 mb-3">
                            {total.toLocaleString('en-IN')} {total === 1 ? 'user' : 'users'} · saved on this device{' '}
                            {istDateTime.format(new Date(current.fetchedAt))} IST
                        </p>
                        {current.users.length === 0 ? (
                            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-slate-500">
                                No users yet.
                            </div>
                        ) : (
                            <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-x-auto">
                                <table className="w-full text-sm">
                                    <thead className="bg-slate-50 text-left text-slate-500">
                                        <tr>
                                            <th className="px-4 py-3 font-medium">ID</th>
                                            <th className="px-4 py-3 font-medium">Name</th>
                                            <th className="px-4 py-3 font-medium">Email</th>
                                            <th className="px-4 py-3 font-medium">Mobile</th>
                                            <th className="px-4 py-3 font-medium">Referral code</th>
                                            <th className="px-4 py-3 font-medium">Referred by</th>
                                            <th className="px-4 py-3 font-medium text-right">Wallet</th>
                                            <th className="px-4 py-3 font-medium">Pro (until, IST)</th>
                                            <th className="px-4 py-3 font-medium">Status</th>
                                            <th className="px-4 py-3 font-medium">Moved to Azure (IST)</th>
                                            <th className="px-4 py-3 font-medium"></th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {current.users.map((u) => {
                                            const status = STATUS[u.status] ?? {
                                                label: `Unknown (${u.status})`,
                                                className: 'bg-slate-100 text-slate-500',
                                            };
                                            return (
                                                <tr key={u.id} className="text-slate-700">
                                                    <td className="px-4 py-3 font-mono" title={u.account_id?.toLowerCase()}>
                                                        {u.id}
                                                    </td>
                                                    <td className="px-4 py-3">{u.name ?? '—'}</td>
                                                    <td className="px-4 py-3">{u.email ?? '—'}</td>
                                                    <td className="px-4 py-3 font-mono">{u.mobile ?? '—'}</td>
                                                    <td className="px-4 py-3 font-mono">{u.referral_code}</td>
                                                    <td
                                                        className="px-4 py-3 font-mono text-xs"
                                                        title={u.referred_by_account?.toLowerCase() ?? undefined}
                                                    >
                                                        {u.referred_by_account ? `${u.referred_by_account.toLowerCase().slice(0, 8)}…` : '—'}
                                                    </td>
                                                    <td className="px-4 py-3 text-right tabular-nums">
                                                        {inr.format(u.wallet_balance_paise / 100)}
                                                    </td>
                                                    <td className="px-4 py-3 whitespace-nowrap">{proText(u)}</td>
                                                    <td className="px-4 py-3">
                                                        <span className={`px-2 py-1 rounded-md text-xs font-medium ${status.className}`}>
                                                            {status.label}
                                                        </span>
                                                    </td>
                                                    <td className="px-4 py-3 whitespace-nowrap">
                                                        {istDateTime.format(new Date(u.created_at))}
                                                    </td>
                                                    <td className="px-4 py-3">
                                                        {u.account_id && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setEditing(u)}
                                                                className="text-amber-700 hover:underline font-medium"
                                                            >
                                                                Pro…
                                                            </button>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </>
                )}

                {editing?.account_id && (
                    <ProPlanDialog
                        accountId={editing.account_id.toLowerCase()}
                        label={editing.name || editing.email || editing.mobile || editing.account_id.toLowerCase()}
                        current={{ plan: editing.pro_plan ?? null, from: editing.pro_from ?? null, until: editing.pro_until ?? null }}
                        onSaved={applyPlan}
                        onClose={() => setEditing(null)}
                    />
                )}

                {saved !== undefined && totalPages > 1 && (
                    // Changing page only shows what is saved; it never queries the database.
                    <nav className="flex justify-between items-center mt-6 text-sm">
                        <button
                            type="button"
                            onClick={() => setPage((p) => p - 1)}
                            disabled={page <= 1 || loading}
                            className="text-amber-700 hover:underline disabled:invisible"
                        >
                            ← Previous
                        </button>
                        <span className="text-slate-500">Page {page} of {totalPages}</span>
                        <button
                            type="button"
                            onClick={() => setPage((p) => p + 1)}
                            disabled={page >= totalPages || loading}
                            className="text-amber-700 hover:underline disabled:invisible"
                        >
                            Next →
                        </button>
                    </nav>
                )}
            </div>
        </div>
    );
}
