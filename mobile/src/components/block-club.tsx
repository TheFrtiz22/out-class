import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { INBOX_KEY } from "~/components/inbox/data";
import { SHEET_CLOSE_MS, Sheet } from "~/components/sheet";
import { Text } from "~/components/text";
import { Button } from "~/components/ui";
import { ApiError, api, errorMessage } from "~/lib/api";
import { haptics } from "~/lib/haptics";
import { useApiQuery } from "~/lib/query";
import { useTheme } from "~/lib/theme";
import type { BlockedClub } from "~/lib/types";

export type BlockTarget = { id: string; name: string };
type BlockResult = { ok: true; blocked: boolean } | { ok: false; error: string };
const BLOCKED = ["clubs.blocked", null] as const;
/** Every list a block changes (the server filters them): read again after a block or an unblock. */
const LISTS = ["explore.directory", "explore.search", "clubs.saved", "events.board", "home.view"];

/** The clubs this person blocked (actions/club-blocks.ts). */
export function useBlockedClubs() {
  const query = useApiQuery<BlockedClub[]>("clubs.blocked");
  return { query, isBlocked: (clubId: string) => !!query.data?.some(club => club.clubId === clubId) };
}

/** Blocks or unblocks a club. A refusal the server returns as data is thrown, so `onError` handles every failure. */
export function useSetClubBlock() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ club, blocked }: { club: BlockTarget; blocked: boolean }) => {
      const result = await api.post<BlockResult>("clubs.block", { clubId: club.id, blocked });
      if (!result.ok) throw new ApiError(409, "CONFLICT", result.error);
      return result;
    },
    onSuccess: (_result, { club, blocked }) => {
      haptics.confirm();
      queryClient.setQueryData<BlockedClub[]>(BLOCKED, current => {
        const rest = (current ?? []).filter(item => item.clubId !== club.id);
        return blocked ? [...rest, { clubId: club.id, name: club.name, color: null, logoUrl: null }] : rest;
      });
      void queryClient.invalidateQueries({ queryKey: BLOCKED });
      void queryClient.invalidateQueries({ queryKey: INBOX_KEY });
      for (const list of LISTS) void queryClient.invalidateQueries({ queryKey: [list] });
    },
    onError: () => haptics.error(),
  });
}

/**
 * Asks before blocking a club, and says what changes (App Store guideline 1.2). Unblock is in Settings → Blocked clubs.
 * `onBlocked` runs once the sheet has closed, so it may leave the screen.
 */
export function BlockClubSheet({ club, onClose, onBlocked }: { club: BlockTarget | null; onClose: () => void; onBlocked?: (club: BlockTarget) => void }) {
  const { colors } = useTheme();
  const block = useSetClubBlock();
  // The name stays on screen while the sheet slides away.
  const last = useRef(club);
  if (club) last.current = club;
  const shown = club ?? last.current;
  const [error, setError] = useState("");
  const after = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (after.current) clearTimeout(after.current); }, []);
  function close() { setError(""); onClose(); }
  return (
    <Sheet open={!!club} onClose={close} title={`Block ${shown?.name ?? "this club"}?`} dismissible={!block.isPending} testID="block-sheet">
      <View style={{ gap: 14 }}>
        <Text variant="body">You won’t see this club or its events in Explore, and its announcements won’t reach you. The club isn’t told.</Text>
        <Text variant="small">Applications and interviews you already have stay as they are. You can unblock it in Settings.</Text>
        {error ? <Text variant="small" color={colors.destructive} accessibilityRole="alert" testID="block-error">{error}</Text> : null}
        <View style={{ gap: 10 }}>
          <Button full label="Block club" testID="block-confirm" loading={block.isPending} disabled={block.isPending} onPress={() => {
            if (!club) return;
            setError("");
            block.mutate({ club, blocked: true }, { onSuccess: () => { close(); if (onBlocked) after.current = setTimeout(() => onBlocked(club), SHEET_CLOSE_MS + 60); }, onError: cause => setError(errorMessage(cause, "Couldn’t block this club. Try again.")) });
          }} />
          <Button full variant="ghost" label="Cancel" testID="block-cancel" disabled={block.isPending} onPress={close} />
        </View>
      </View>
    </Sheet>
  );
}
