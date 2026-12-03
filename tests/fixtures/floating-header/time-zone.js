/* Browser fixtures have no account and no server. Times read in Eastern Time, the campus zone and the
   zone the hand-listed test mocks use (tests/helpers/shell-stubs.cjs), so a fixture reads the same on any
   machine; the setting never saves. */
const zone = 'America/New_York'
export function useDeviceTimeZone() { return zone }
export function useTimeZoneSetting() { return { timeZone: zone, saved: zone, device: zone, canChange: false, change: async () => null, adopt: () => {} } }
export function useTimeZone() { return zone }
export async function saveTimezone(input) { return { timezone: input } }
export async function recordDetectedTimezone(input) { return { timezone: input } }
