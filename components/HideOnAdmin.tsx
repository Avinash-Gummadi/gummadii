'use client';

import { usePathname } from 'next/navigation';

/**
 * Shows its children everywhere except the admin area (/admin and below), which has its own
 * header. Used for the public site's fixed header: on admin pages it covered the "← Dashboard"
 * link and the page titles.
 */
export default function HideOnAdmin({ children }: { children: React.ReactNode }) {
    const pathname = usePathname();
    if (pathname === '/admin' || pathname?.startsWith('/admin/')) return null;
    return <>{children}</>;
}
