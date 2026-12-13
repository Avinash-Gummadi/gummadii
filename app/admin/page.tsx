import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ADMIN_COOKIE } from '@/lib/auth-util';
import LogoutButton from './LogoutButton';

export default async function AdminDashboard() {
    // Double check cookie here if needed, but middleware handles it.

    const files = [
        { name: 'Groups', file: 'groups.json', desc: 'Manage business groups information' },
        { name: 'Businesses', file: 'businesses.json', desc: 'Add or edit child companies' },
        { name: 'Pages', file: 'pages.json', desc: 'Edit static page content' },
        { name: 'SEO', file: 'seo.json', desc: 'Global SEO settings' },
        { name: 'News', file: 'news.json', desc: 'Manage news items' },
        { name: 'Careers', file: 'careers.json', desc: 'Manage job postings' },
    ];

    return (
        <div className="min-h-screen bg-slate-50 p-8">
            <div className="max-w-6xl mx-auto">
                <header className="flex justify-between items-center mb-12">
                    <div>
                        <h1 className="text-3xl font-bold text-slate-900">Gummadi OS</h1>
                        <p className="text-slate-500">System Dashboard</p>
                    </div>
                    {/* Clears the admin data saved in this browser, then deletes the admin cookie. */}
                    <LogoutButton logout={async () => {
                        'use server';
                        const cookieStore = await cookies();
                        cookieStore.delete(ADMIN_COOKIE);
                        redirect('/');
                    }} />
                </header>

                <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500 mb-4">Database</h2>
                <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6 mb-12">
                    {/* The Users page shows the copy saved in this browser; Azure SQL is queried
                        only by its Reload button. prefetch={false} keeps it from loading in the background. */}
                    <Link
                        href="/admin/users"
                        prefetch={false}
                        className="block bg-white p-6 rounded-xl border border-slate-200 shadow-sm hover:shadow-lg transition-all hover:border-amber-500 group"
                    >
                        <div className="flex justify-between items-start mb-4">
                            <div className="p-3 bg-slate-100 rounded-lg group-hover:bg-amber-100 transition-colors">
                                <span className="font-mono text-xs text-slate-500 group-hover:text-amber-700">Azure SQL</span>
                            </div>
                        </div>
                        <h3 className="text-xl font-bold text-slate-900 mb-2">Users (Azure SQL)</h3>
                        <p className="text-slate-600 text-sm">Accounts that moved to Azure (Pro, wallet top-up), with their Pro plans. Shows the copy saved on this device; only Reload queries the database.</p>
                    </Link>
                    {/* Every account (Free ones, and the "moved" rows). Reload reads Supabase only. */}
                    <Link
                        href="/admin/supabase-users"
                        prefetch={false}
                        className="block bg-white p-6 rounded-xl border border-slate-200 shadow-sm hover:shadow-lg transition-all hover:border-amber-500 group"
                    >
                        <div className="flex justify-between items-start mb-4">
                            <div className="p-3 bg-slate-100 rounded-lg group-hover:bg-amber-100 transition-colors">
                                <span className="font-mono text-xs text-slate-500 group-hover:text-amber-700">Supabase</span>
                            </div>
                        </div>
                        <h3 className="text-xl font-bold text-slate-900 mb-2">Users (Supabase)</h3>
                        <p className="text-slate-600 text-sm">Every account, including Free ones. Give Pro from here. Shows the copy saved on this device; Reload never wakes Azure.</p>
                    </Link>
                </div>

                <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500 mb-4">Content (JSON files)</h2>
                <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
                    {files.map((item) => (
                        <Link
                            key={item.file}
                            href={`/admin/edit/${item.file}`}
                            className="block bg-white p-6 rounded-xl border border-slate-200 shadow-sm hover:shadow-lg transition-all hover:border-amber-500 group"
                        >
                            <div className="flex justify-between items-start mb-4">
                                <div className="p-3 bg-slate-100 rounded-lg group-hover:bg-amber-100 transition-colors">
                                    <span className="font-mono text-xs text-slate-500 group-hover:text-amber-700">{item.file}</span>
                                </div>
                            </div>
                            <h3 className="text-xl font-bold text-slate-900 mb-2">{item.name}</h3>
                            <p className="text-slate-600 text-sm">{item.desc}</p>
                        </Link>
                    ))}
                </div>
            </div>
        </div>
    );
}
