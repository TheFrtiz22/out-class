/* Browser fixtures have no account time zone and no server: times read in the device's zone, as the
   real contexts/time-zone.tsx does for a signed-out viewer, and the setting never saves. */
const device = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York'
export function useDeviceTimeZone() { return device() }
export function useTimeZoneSetting() { const zone = device(); return { timeZone: zone, saved: null, device: zone, canChange: false, change: async () => null, adopt: () => {} } }
export function useTimeZone() { return device() }
export async function saveTimezone(zone) { return { timezone: zone } }
export async function recordDetectedTimezone(zone) { return { timezone: zone } }
