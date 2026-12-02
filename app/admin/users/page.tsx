import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ADMIN_COOKIE, isAdminToken } from '@/lib/auth-util';
import UsersView from './UsersView';

/**
 * /admin/users. No database call here: UsersView shows the copy saved in the admin's browser
 * and queries Azure SQL only when the admin clicks Reload.
 */
export default async function AdminUsersPage() {
    // proxy.ts already guards /admin; checked again because this page leads to user data.
    const cookieStore = await cookies();
    if (!isAdminToken(cookieStore.get(ADMIN_COOKIE)?.value)) {
        redirect('/admin/login');
    }

    return <UsersView />;
}
