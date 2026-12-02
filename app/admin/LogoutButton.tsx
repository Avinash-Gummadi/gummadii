'use client';

import { clearAdminCache } from '@/lib/admin-device-cache';

/**
 * Removes the admin data saved in this browser (user lists etc.), then runs the server
 * logout, which deletes the admin cookie and redirects.
 */
export default function LogoutButton({ logout }: { logout: () => Promise<void> }) {
    return (
        <form
            action={async () => {
                clearAdminCache();
                await logout();
            }}
        >
            <button className="text-red-600 hover:text-red-700 font-medium">Logout</button>
        </form>
    );
}
