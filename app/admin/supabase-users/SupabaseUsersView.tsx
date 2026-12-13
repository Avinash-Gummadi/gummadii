'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useAdminCache } from '@/lib/admin-device-cache';
import ProPlanDialog, { type AccountPlan } from '../ProPlanDialog';

/**
 * Every account in Supabase (all accounts have a row there: Free ones, and a "moved" row for
 * accounts that moved to Azure). Shows the copy saved in this browser; only "Reload from Supabase"
 * queries Supabase (never Azure). "Pro…" gives Pro (wakes Azure; the account moves to Azure).
 */

type SupabaseUser = {
    accountId: string;
    name: string | null;
    email: string | null;
    phone: string | null;
    companyName: string | null;
    walletRupees: number;
    movedToAzureAt: number | null; // ms
    createdAt: number | null; // ms
    legacyPlan: string | null; // old system (`subscriptions`)
    legacyExpires: string | null; // ISO (UTC)
    legacyActive: boolean | null;
};

type SavedPage = { users: SupabaseUser[]; total: number; pageSize: number; fetchedAt: string };
type SavedUsers = { pages: Record<string, SavedPage> };

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const istDate = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium' });
const istDateTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

function legacyPlanText(u: SupabaseUser): string {
    if (!u.legacyPlan || u.legacyPlan === 'free') return '—';
    const expires = u.legacyExpires ? new Date(u.legacyExpires) : null;
    const running = u.legacyActive && expires && expires.getTime() > Date.now();
    return `${u.legacyPlan}${expires ? ` · until ${istDate.format(expires)}` : ''}${running ? '' : ' (ended)'}`;
}

export default function SupabaseUsersView() {
    const [saved, save] = useAdminCache<SavedUsers>('supabase-users');
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [editing, setEditing] = useState<SupabaseUser | null>(null);

    const pages = saved?.pages ?? {};
    const current = pages[String(page)];
    const latest = Object.values(pages).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))[0];
    const total = latest?.total ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / (latest?.pageSize ?? 50)));

    async function reload() {
        setLoading(true);
        setError(null);
        try {
            const res = await fetch(`/api/admin/supabase/users?page=${page}`, { cache: 'no-store' });
            if (res.status === 401) {
                window.location.href = '/admin/login';
                return;
            }
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.detail || body.error || `HTTP ${res.status}`);
            save({
                pages: {
                    ...pages,
                    [String(page)]: { users: body.users, total: body.total, pageSize: body.pageSize, fetchedAt: body.fetchedAt },
                },
            });
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unknown error');
        } finally {
            setLoading(false);
        }
    }

    /** After a Pro change: the account is in Azure now (shown until the next Reload). */
    function markMoved(plan: AccountPlan) {
        if (!current) return;
        save({
            pages: {
                ...pages,
                [String(page)]: {
                    ...current,
                    users: current.users.map((u) =>
                        u.accountId === plan.accountId && u.movedToAzureAt == null ? { ...u, movedToAzureAt: Date.now() } : u,
                    ),
                },
            },
        });
    }

    return (
        <div className="min-h-screen bg-slate-50 p-4 md:p-8">
            <div className="max-w-7xl mx-auto">
                <header className="flex flex-wrap justify-between items-end gap-4 mb-8">
                    <div>
                        <Link href="/admin" className="text-sm text-slate-500 hover:text-amber-700">
                            ← Dashboard
                        </Link>
                        <h1 className="text-3xl font-bold text-slate-900 mt-2">Users (Supabase)</h1>
                        <p className="text-slate-500">Every account. Pro plans of moved accounts: Users (Azure SQL).</p>
                    </div>
                    <div className="text-right">
                        <button
                            type="button"
                            onClick={reload}
                            disabled={loading || saved === undefined}
                            className="bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white font-medium px-4 py-2 rounded-lg"
                        >
                            {loading ? 'Loading…' : 'Reload from Supabase'}
                        </button>
                        <p className="text-xs text-slate-500 mt-2">Reads Supabase only; never wakes Azure.</p>
                    </div>
                </header>

                {error && (
                    <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-6 mb-6">
                        <p className="font-semibold mb-2">Could not load users from Supabase</p>
                        <p className="font-mono text-sm break-words">{error}</p>
                        {current && <p className="text-sm text-red-700 mt-3">The list below is the copy saved earlier.</p>}
                    </div>
                )}

                {saved === undefined ? (
                    <p className="text-slate-500">Reading the copy saved on this device…</p>
                ) : !current ? (
                    <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-slate-500">
                        {page === 1
                            ? 'Nothing saved on this device yet. Click “Reload from Supabase” to load the users.'
                            : `Page ${page} isn't saved on this device. Click “Reload from Supabase” to load it.`}
                    </div>
                ) : (
                    <>
                        <p className="text-sm text-slate-500 mb-3">
                            {total.toLocaleString('en-IN')} {total === 1 ? 'account' : 'accounts'} · saved on this device{' '}
                            {istDateTime.format(new Date(current.fetchedAt))} IST
                        </p>
                        {current.users.length === 0 ? (
                            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-slate-500">No users yet.</div>
                        ) : (
                            <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-x-auto">
                                <table className="w-full text-sm">
                                    <thead className="bg-slate-50 text-left text-slate-500">
                                        <tr>
                                            <th className="px-4 py-3 font-medium">Name</th>
                                            <th className="px-4 py-3 font-medium">Email</th>
                                            <th className="px-4 py-3 font-medium">Mobile</th>
                                            <th className="px-4 py-3 font-medium">Company</th>
                                            <th className="px-4 py-3 font-medium text-right">Wallet</th>
                                            <th className="px-4 py-3 font-medium">Old-system plan</th>
                                            <th className="px-4 py-3 font-medium">In Azure since</th>
                                            <th className="px-4 py-3 font-medium">Joined</th>
                                            <th className="px-4 py-3 font-medium"></th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {current.users.map((u) => (
                                            <tr key={u.accountId} className="text-slate-700">
                                                <td className="px-4 py-3" title={u.accountId}>{u.name ?? '—'}</td>
                                                <td className="px-4 py-3">{u.email ?? '—'}</td>
                                                <td className="px-4 py-3 font-mono">{u.phone ?? '—'}</td>
                                                <td className="px-4 py-3">{u.companyName ?? '—'}</td>
                                                <td className="px-4 py-3 text-right tabular-nums">
                                                    {/* After a move the wallet lives in Azure (Supabase keeps 0). */}
                                                    {u.movedToAzureAt ? '—' : inr.format(u.walletRupees)}
                                                </td>
                                                <td className="px-4 py-3 whitespace-nowrap">{legacyPlanText(u)}</td>
                                                <td className="px-4 py-3 whitespace-nowrap">
                                                    {u.movedToAzureAt ? istDate.format(new Date(u.movedToAzureAt)) : '—'}
                                                </td>
                                                <td className="px-4 py-3 whitespace-nowrap">
                                                    {u.createdAt ? istDate.format(new Date(u.createdAt)) : '—'}
                                                </td>
                                                <td className="px-4 py-3">
                                                    <button
                                                        type="button"
                                                        onClick={() => setEditing(u)}
                                                        className="text-amber-700 hover:underline font-medium"
                                                    >
                                                        Pro…
                                                    </button>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </>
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

            {editing && (
                <ProPlanDialog
                    accountId={editing.accountId}
                    label={editing.name || editing.email || editing.phone || editing.accountId}
                    onSaved={markMoved}
                    onClose={() => setEditing(null)}
                />
            )}
        </div>
    );
}
