'use client';

import { useState } from 'react';
import { addDays, formatDay, istDay, istLastDay } from '@/lib/ist-dates';

/**
 * Give, change or end a user's Pro (POST /api/admin/pro-plan; lib/admin-plans.ts). Used by the
 * Supabase and Azure user lists. Saving wakes Azure SQL once. An account still in Supabase moves
 * to Azure. The user sees the change at their next login.
 */

export type AccountPlan = {
    accountId: string;
    plan: 'monthly' | 'yearly' | null;
    from: string | null; // ISO (UTC)
    until: string | null; // ISO (UTC)
    status: number;
};

type Props = {
    accountId: string;
    /** Shown in the title (name, email or mobile). */
    label: string;
    /** The plan as last loaded, if known (prefills the form). */
    current?: { plan: 'monthly' | 'yearly' | null; from: string | null; until: string | null } | null;
    onSaved: (plan: AccountPlan) => void;
    onClose: () => void;
};

const PLAN_DAYS = { monthly: 30, yearly: 365 } as const;

export default function ProPlanDialog({ accountId, label, current, onSaved, onClose }: Props) {
    const running = !!current?.until && new Date(current.until).getTime() > Date.now();
    const today = istDay();
    const [plan, setPlan] = useState<'monthly' | 'yearly'>(current?.plan ?? 'monthly');
    const [from, setFrom] = useState(running && current?.from ? istDay(new Date(current.from)) : today);
    const [until, setUntil] = useState(
        running && current?.until ? istLastDay(current.until) : addDays(today, PLAN_DAYS.monthly - 1),
    );
    const [untilEdited, setUntilEdited] = useState(running);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    function choosePlan(next: 'monthly' | 'yearly') {
        setPlan(next);
        if (!untilEdited) setUntil(addDays(from, PLAN_DAYS[next] - 1));
    }

    function chooseFrom(next: string) {
        setFrom(next);
        if (!untilEdited && next) setUntil(addDays(next, PLAN_DAYS[plan] - 1));
    }

    async function send(body: Record<string, unknown>) {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch('/api/admin/pro-plan', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accountId, ...body }),
                cache: 'no-store',
            });
            if (res.status === 401) {
                window.location.href = '/admin/login'; // admin session ended
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            onSaved(data.plan as AccountPlan);
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Unknown error');
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true">
            <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-2xl">
                <h2 className="text-lg font-bold text-slate-900">Pro plan</h2>
                <p className="mb-5 truncate text-sm text-slate-500" title={label}>{label}</p>

                <form
                    className="space-y-4"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void send({ action: 'set', plan, from, until });
                    }}
                >
                    <div className="flex gap-2">
                        {(['monthly', 'yearly'] as const).map((p) => (
                            <button
                                key={p}
                                type="button"
                                onClick={() => choosePlan(p)}
                                className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium capitalize ${
                                    plan === p ? 'border-amber-600 bg-amber-50 text-amber-800' : 'border-slate-300 text-slate-600'
                                }`}
                            >
                                {p}
                            </button>
                        ))}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                        <label className="text-sm text-slate-700">
                            Start (IST)
                            <input
                                type="date"
                                required
                                value={from}
                                onChange={(e) => chooseFrom(e.target.value)}
                                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900"
                            />
                        </label>
                        <label className="text-sm text-slate-700">
                            End (IST, included)
                            <input
                                type="date"
                                required
                                min={from}
                                value={until}
                                onChange={(e) => {
                                    setUntil(e.target.value);
                                    setUntilEdited(true);
                                }}
                                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900"
                            />
                        </label>
                    </div>
                    <p className="text-xs text-slate-500">
                        Pro from the start of {from ? formatDay(from) : '…'} to the end of {until ? formatDay(until) : '…'}.
                        {from > today && ' It starts later: until then the user stays as they are.'} Saving wakes Azure; an
                        account still in Supabase moves to Azure. The user sees it at their next login.
                    </p>

                    {error && <p className="break-words rounded-lg bg-red-50 p-3 font-mono text-sm text-red-700">{error}</p>}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                        {running ? (
                            <button
                                type="button"
                                disabled={saving}
                                onClick={() => {
                                    if (window.confirm('End Pro now for this user?')) void send({ action: 'end' });
                                }}
                                className="rounded-lg px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-60"
                            >
                                End Pro now
                            </button>
                        ) : (
                            <span />
                        )}
                        <div className="flex gap-2">
                            <button type="button" onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={saving}
                                className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-60"
                            >
                                {saving ? 'Saving…' : 'Save'}
                            </button>
                        </div>
                    </div>
                </form>
            </div>
        </div>
    );
}
