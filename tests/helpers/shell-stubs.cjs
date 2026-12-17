// Stubs for the persistent-shell modules, for unit harnesses that replace every other `@/` import.
// Outside app/(workspace) there is no shell, so pages render their own (as on `/` and `/preview`).
module.exports = {
  '@/components/ui/confirm-dialog': require('./confirm-stub.cjs'),
  '@/components/shell/workspace-shell-context': { useShellBindings() {}, useInWorkspaceShell: () => false, WorkspaceShellContext: null },
  '@/lib/shell-metrics': { countShellStart() {} },
  // The admin Reports badge polls a server action; outside a live admin shell it reads zero.
  '@/components/admin/use-admin-reports-badge': { useAdminReportsBadge: () => 0 },
  // The viewer's saved time zone comes from the signed-in session; harnesses read campus time.
  '@/contexts/time-zone': { useTimeZone: () => 'America/New_York' },
  // The shell takes its server time reading once mounted; harnesses render on the device clock.
  '@/hooks/use-server-now': { useServerAnchoredNow: (serverNow) => serverNow ?? Date.now() },
}
