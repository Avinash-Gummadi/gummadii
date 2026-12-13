import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ADMIN_COOKIE, isAdminToken } from '@/lib/auth-util';
import SupabaseUsersView from './SupabaseUsersView';

/**
 * /admin/supabase-users. No database call here: SupabaseUsersView shows the copy saved in the
 * admin's browser and queries Supabase only when the admin clicks Reload (never Azure, except
 * when the admin saves a Pro change).
 */
export default async function AdminSupabaseUsersPage() {
    // proxy.ts already guards /admin; checked again because this page leads to user data.
    const cookieStore = await cookies();
    if (!isAdminToken(cookieStore.get(ADMIN_COOKIE)?.value)) {
        redirect('/admin/login');
    }

    return <SupabaseUsersView />;
}
