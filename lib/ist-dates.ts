/**
 * India calendar days ('YYYY-MM-DD', IST = UTC+5:30) for admin date pickers. The pro-plan API takes
 * these days and stores UTC: Pro runs from the start of the start day to the end of the end day.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The IST calendar day of a moment. */
export function istDay(moment: Date | number = Date.now()): string {
    return new Date(new Date(moment).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** A calendar day plus `days` days. */
export function addDays(day: string, days: number): string {
    return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The last IST day covered by an end moment (Pro ends at the end of that day). */
export function istLastDay(until: string | Date): string {
    return istDay(new Date(until).getTime() - 1000);
}

/** "2 Dec 2026" for an IST calendar day. */
export function formatDay(day: string): string {
    return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', {
        timeZone: 'UTC',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
    });
}
