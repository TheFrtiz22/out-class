/**
 * The bell's unread number. Live: ordinary rows plus the durable feed's own count (durable rows in the
 * list are counted there, not twice). Demo has no durable feed: its letters and announcements are
 * ordinary rows, so every unread row counts, matching the Inbox.
 */
export function shellUnreadCount(notifications: { durableId?: string | null; read?: boolean }[], durableUnread: number, demo: boolean) {
  return demo
    ? notifications.filter(n => !n.read).length
    : notifications.filter(n => !n.durableId && !n.read).length + durableUnread
}
